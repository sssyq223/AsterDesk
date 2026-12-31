import assert from "node:assert/strict";
import test from "node:test";

const {
  FILE_MANAGER_PLUGIN_TAB,
  activateWorkPanelTabState,
  browserPluginTab,
  closeWorkPanelTabState,
  emptyWorkPanelContext,
  fileWorkPanelTab,
  hasPluginView,
  isKnownWorkPanelTab,
  isToolWorkPanelTab,
  normalizeWorkPanelFilePath,
  newWorkPanelTab,
  openWorkPanelTabState,
  pluginWorkPanelTab,
  preferredFileWorkPanelTab,
  reorderWorkPanelTabsState,
  replaceWorkPanelTabState,
  sanitizeWorkPanelTabsState,
  sessionBrowserTab,
  switchWorkPanelContextState,
  toolWorkPanelTab,
} = await import("../src/lib/work-panel-tabs.ts");

test("work panel tabs open on demand and deduplicate by resource", () => {
  const empty = { tabs: [], activeTabId: null };
  const review = openWorkPanelTabState(empty, toolWorkPanelTab("review"));
  const file = openWorkPanelTabState(review, fileWorkPanelTab("src/App.tsx"));
  const reopened = openWorkPanelTabState(file, toolWorkPanelTab("review"));

  assert.deepEqual(reopened.tabs.map((tab) => tab.id), ["review", "file:src/App.tsx"]);
  assert.equal(reopened.activeTabId, "review");
});

test("new tabs are unique launcher pages and replace themselves with a tool", () => {
  const first = newWorkPanelTab();
  const second = newWorkPanelTab();
  assert.equal(first.kind, "new");
  assert.equal(second.kind, "new");
  assert.match(first.id, /^new:/);
  assert.notEqual(first.id, second.id);

  const state = openWorkPanelTabState(
    openWorkPanelTabState({ tabs: [], activeTabId: null }, first),
    second,
  );
  const replaced = replaceWorkPanelTabState(
    state,
    second.id,
    browserPluginTab("https://example.com"),
  );

  assert.deepEqual(replaced.tabs.map((tab) => tab.id), [first.id, browserPluginTab("https://example.com").id]);
  assert.equal(replaced.activeTabId, browserPluginTab("https://example.com").id);
  assert.equal(replaced.tabs.find((tab) => tab.id === first.id)?.kind, "new");
});

test("browser location links deduplicate while the empty browser is a launcher template", () => {
  const first = browserPluginTab("https://example.com/one");
  const second = browserPluginTab("https://example.com/two");
  const reopened = browserPluginTab("https://example.com/one");
  assert.notEqual(first.id, second.id);
  assert.equal(first.id, reopened.id);
  assert.equal(first.resource, "pi.browser/browser");
  assert.equal(first.location, "https://example.com/one");
  assert.equal(browserPluginTab().id, "plugin:pi.browser/browser");
});

test("New -> Browser keeps the old page and creates independent blank tabs in the same session", () => {
  const template = sessionBrowserTab(browserPluginTab(), "session A");
  const old = { ...template, location: "http://127.0.0.1:5173/", title: "MoldPilot", favicon: "old.ico" };
  let state = { tabs: [old], activeTabId: old.id };
  const ids = new Set([old.id]);
  for (let i = 0; i < 2; i++) {
    const launcher = newWorkPanelTab();
    state = openWorkPanelTabState(state, launcher);
    state = replaceWorkPanelTabState(state, launcher.id, template);
    const fresh = state.tabs.find(tab => tab.id === state.activeTabId);
    assert.equal(fresh.resource, "pi.browser/browser");
    assert.equal(ids.has(fresh.id), false);
    assert.ok(fresh.id.startsWith("session:session%20A:"));
    assert.equal(fresh.location, undefined);
    assert.equal(fresh.title, undefined);
    assert.equal(fresh.favicon, undefined);
    assert.equal(state.tabs.some(tab => tab.id === launcher.id), false);
    assert.deepEqual(state.tabs[0], old);
    ids.add(fresh.id);
  }
  assert.equal(state.tabs.length, 3);
  const closed = closeWorkPanelTabState(state, state.activeTabId);
  assert.equal(closed.tabs.length, 2);
  assert.deepEqual(activateWorkPanelTabState(closed, old.id).tabs[0], old);
});

test("New -> ordinary plugin still selects its existing singleton", () => {
  const files = pluginWorkPanelTab("pi.file-manager", "manager");
  const launcher = newWorkPanelTab();
  const state = replaceWorkPanelTabState({ tabs: [files, launcher], activeTabId: launcher.id }, launcher.id, files);
  assert.deepEqual(state, { tabs: [files], activeTabId: files.id });
});

test("selecting an already-open tool removes only the source launcher tab", () => {
  const browser = browserPluginTab("https://example.com");
  const launcher = newWorkPanelTab();
  const state = {
    tabs: [browser, launcher],
    activeTabId: launcher.id,
  };
  const replaced = replaceWorkPanelTabState(state, launcher.id, browser);

  assert.deepEqual(replaced.tabs, [browser]);
  assert.equal(replaced.activeTabId, browser.id);
});

test("file tabs normalize lexical paths and remain distinct by resource", () => {
  const first = fileWorkPanelTab("src\\App.tsx");
  const equivalent = fileWorkPanelTab("./src//components/../App.tsx");
  const second = fileWorkPanelTab("test/App.tsx");

  assert.equal(first.id, "file:src/App.tsx");
  assert.equal(equivalent.id, first.id);
  assert.notEqual(first.id, second.id);
  assert.equal(normalizeWorkPanelFilePath("../src/../App.tsx"), "../App.tsx");
  assert.equal(normalizeWorkPanelFilePath("/repo/./src/../App.tsx"), "/repo/App.tsx");
});

test("closing the active tab selects its right neighbor then its left", () => {
  const state = {
    tabs: [
      toolWorkPanelTab("review"),
      fileWorkPanelTab("src/App.tsx"),
      browserPluginTab(),
    ],
    activeTabId: "file:src/App.tsx",
  };
  const middleClosed = closeWorkPanelTabState(state, "file:src/App.tsx");
  const endClosed = closeWorkPanelTabState(middleClosed, browserPluginTab().id);

  assert.equal(middleClosed.activeTabId, browserPluginTab().id);
  assert.equal(endClosed.activeTabId, "review");
});

test("closing an inactive tab preserves selection and the last close empties state", () => {
  const state = {
    tabs: [toolWorkPanelTab("review"), browserPluginTab()],
    activeTabId: "review",
  };
  const inactiveClosed = closeWorkPanelTabState(state, browserPluginTab().id);
  const empty = closeWorkPanelTabState(inactiveClosed, "review");

  assert.equal(inactiveClosed.activeTabId, "review");
  assert.deepEqual(empty, { tabs: [], activeTabId: null });
});

test("activation ignores stale tab ids", () => {
  const state = { tabs: [toolWorkPanelTab("review")], activeTabId: "review" };
  assert.equal(activateWorkPanelTabState(state, "missing"), state);
});

test("reordering tabs preserves the active tab and supports both sides of a target", () => {
  const state = {
    tabs: [toolWorkPanelTab("review"), browserPluginTab(), fileWorkPanelTab("src/App.tsx")],
    activeTabId: "review",
  };
  const movedRight = reorderWorkPanelTabsState(state, "review", browserPluginTab().id, true);
  assert.deepEqual(movedRight.tabs.map((tab) => tab.id), [browserPluginTab().id, "review", "file:src/App.tsx"]);
  assert.equal(movedRight.activeTabId, "review");
  const movedLeft = reorderWorkPanelTabsState(movedRight, "review", browserPluginTab().id, false);
  assert.deepEqual(movedLeft.tabs.map((tab) => tab.id), ["review", browserPluginTab().id, "file:src/App.tsx"]);
});

test("unknown retained tabs are discarded without losing a known selection", () => {
  const stale = { id: "removed", kind: "removed" };
  const selected = sanitizeWorkPanelTabsState({
    tabs: [stale, browserPluginTab(), toolWorkPanelTab("review")],
    activeTabId: browserPluginTab().id,
  });
  const staleSelected = sanitizeWorkPanelTabsState({
    tabs: [browserPluginTab(), stale, toolWorkPanelTab("review")],
    activeTabId: "removed",
  });

  assert.equal(isKnownWorkPanelTab(stale), false);
  assert.deepEqual(selected.tabs.map((tab) => tab.id), [
    browserPluginTab().id,
    "review",
  ]);
  assert.equal(selected.activeTabId, browserPluginTab().id);
  assert.equal(staleSelected.activeTabId, "review");
});

test("only plugin views are launchable tools", () => {
  assert.equal(isToolWorkPanelTab(browserPluginTab()), true);
  assert.equal(isToolWorkPanelTab(toolWorkPanelTab("review")), false);
  assert.equal(isToolWorkPanelTab(fileWorkPanelTab("README.md")), false);
  assert.equal(isToolWorkPanelTab(pluginWorkPanelTab("pi.file-manager", "manager")), true);
  assert.equal(isKnownWorkPanelTab({ id: "browser", kind: "browser" }), false);
  assert.equal(isKnownWorkPanelTab(newWorkPanelTab()), true);
});

test("retired Git tabs cannot reopen or replace review/browser resources", () => {
  const git = { id: "git", kind: "git" };
  const browser = browserPluginTab("https://example.com");
  const review = toolWorkPanelTab("review");
  const state = { tabs: [browser, git, review], activeTabId: "git" };
  const cleaned = sanitizeWorkPanelTabsState(state);
  assert.deepEqual(cleaned, { tabs: [browser, review], activeTabId: "review" });
  assert.deepEqual(openWorkPanelTabState(cleaned, git), cleaned);
  assert.deepEqual(replaceWorkPanelTabState(cleaned, browser.id, git), cleaned);
  const context = { ...state, open: true, fileRequest: null };
  const restored = switchWorkPanelContextState({ old: context }, undefined, emptyWorkPanelContext(), "old");
  assert.deepEqual(restored.visible.tabs.map(tab => tab.kind), ["plugin", "review"]);
  assert.equal(restored.visible.activeTabId, "review");
  assert.deepEqual(sanitizeWorkPanelTabsState({ tabs: [git], activeTabId: "git" }), { tabs: [], activeTabId: null });
});

test("a host-chosen project file prefers the bundled file view", () => {
  // A plan or goal artifact is project markdown the host opens for the user, so
  // it lands in the same view the user's own file work uses. The bundle is
  // never required: without that view the host file tab remains.
  const fileView = { pluginId: "pi.file-manager", viewId: "manager" };
  const openedInView = preferredFileWorkPanelTab("plans/plan.md", [fileView]);

  assert.equal(hasPluginView([fileView], FILE_MANAGER_PLUGIN_TAB), true);
  const sidebarView = { ...fileView, placement: "sidebar" };
  assert.equal(hasPluginView([sidebarView], FILE_MANAGER_PLUGIN_TAB), false);
  assert.deepEqual(preferredFileWorkPanelTab("plans/plan.md", [sidebarView]), fileWorkPanelTab("plans/plan.md"));
  assert.equal(
    hasPluginView(
      [{ pluginId: "pi.browser", viewId: "browser" }],
      FILE_MANAGER_PLUGIN_TAB,
    ),
    false,
  );
  assert.equal(openedInView.kind, "plugin");
  assert.equal(openedInView.id, "plugin:pi.file-manager/manager");
  assert.equal(openedInView.location, "plans/plan.md");
  assert.deepEqual(
    preferredFileWorkPanelTab("plans/plan.md", []),
    fileWorkPanelTab("plans/plan.md"),
  );
});

test("empty work panel context has no visible or retained resource state", () => {
  assert.deepEqual(emptyWorkPanelContext(), {
    open: false,
    tabs: [],
    activeTabId: null,
    fileRequest: null,
  });
});

test("switching work panel contexts isolates session tabs and visible state", () => {
  const sessionA = {
    open: true,
    tabs: [browserPluginTab(), fileWorkPanelTab("src/App.tsx")],
    activeTabId: "file:src/App.tsx",
    fileRequest: { path: "src/App.tsx", seq: 4 },
  };
  const sessionB = {
    open: false,
    tabs: [browserPluginTab()],
    activeTabId: browserPluginTab().id,
    fileRequest: null,
  };

  const toB = switchWorkPanelContextState(
    { "session-b": sessionB },
    "session-a",
    sessionA,
    "session-b",
  );
  const scopedA = { ...sessionA, tabs: [
    { ...sessionA.tabs[0], id: "session:session-a:" + sessionA.tabs[0].id },
    sessionA.tabs[1],
  ] };
  const scopedB = { ...sessionB,
    tabs: [{ ...sessionB.tabs[0], id: "session:session-b:" + sessionB.tabs[0].id }],
    activeTabId: "session:session-b:" + sessionB.activeTabId,
  };
  assert.deepEqual(toB.contexts["session-a"], scopedA);
  assert.deepEqual(toB.visible, scopedB);

  const backToA = switchWorkPanelContextState(
    toB.contexts,
    "session-b",
    toB.visible,
    "session-a",
  );
  assert.deepEqual(backToA.contexts["session-b"], scopedB);
  assert.deepEqual(backToA.visible, scopedA);
  assert.notEqual(backToA.visible.tabs, toB.visible.tabs);
});

test("switching to a session without context returns an isolated empty state", () => {
  const sessionA = {
    open: true,
    tabs: [toolWorkPanelTab("review")],
    activeTabId: "review",
    fileRequest: null,
  };
  const switched = switchWorkPanelContextState(
    {},
    "session-a",
    sessionA,
    "session-new",
  );

  assert.deepEqual(switched.contexts["session-a"], sessionA);
  assert.deepEqual(switched.visible, emptyWorkPanelContext());
  switched.visible.tabs.push(browserPluginTab());
  assert.deepEqual(switched.contexts["session-a"].tabs, sessionA.tabs);
});

test("a newer retained artifact is not overwritten by a stale visible projection", () => {
  const staleVisible = emptyWorkPanelContext();
  const retained = {
    open: true,
    tabs: [toolWorkPanelTab("review")],
    activeTabId: "review",
    fileRequest: null,
  };
  const switched = switchWorkPanelContextState(
    { "session-a": retained },
    "session-a",
    staleVisible,
    "session-b",
  );

  assert.deepEqual(switched.contexts["session-a"], retained);
  assert.deepEqual(switched.visible, emptyWorkPanelContext());
});
