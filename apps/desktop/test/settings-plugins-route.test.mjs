import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import ts from "typescript";
import { sidebarViews } from "@asterdesk/shared";
import * as pluginPageRouting from "../src/lib/plugin-page-routing.ts";
import { searchSettings, visibleSettingsNav } from "../src/lib/settings-search.ts";

const root = new URL("../src/", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const noop = () => {};
// Execute production TS/JSX and its event handlers. Only hooks and IPC/UI
// boundaries are synthetic; no app launch, persistence or user data is used.
function load(path, mocks) {
  const exports = {};
  const code = ts.transpileModule(read(path), {
    fileName: path,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText;
  new Function("require", "exports", code)((id) => {
    if (id in mocks) return mocks[id];
    if (id === "react/jsx-runtime") return createRequire(import.meta.url)(id);
    if (id.startsWith(".")) return new Proxy({}, { get: (_, name) => name });
    throw new Error(`Unmocked boundary: ${id}`);
  }, exports);
  return exports;
}

function fixture() {
  let state = {
    page: "chat", settingsTab: "general", settingsAnchor: null, settings: {},
    navStack: [{ page: "chat", sessionId: "fixture-session" }], navIndex: 0,
    activeSessionId: "fixture-session", refreshProviders: noop,
    selectSession: (id) => { state.activeSessionId = id; },
  };
  const set = (patch) => { state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) }; };
  const { createInteractionSlice } = load("stores/slices/interaction-slice.ts", {
    i18next: { t: (key) => key },
    "../../lib/plugin-page-routing": pluginPageRouting,
  });
  set(createInteractionSlice({ get: () => state, set, runtime: { beginNavigationIntent: () => 1 }, interactionRuntime: {} }));
  const store = (select) => select(state);
  store.getState = () => state;
  store.setState = set;
  return { get: () => state, set, store };
}

function hooks() {
  const slots = [];
  let cursor = 0, pending = [];
  return {
    begin() { cursor = 0; pending = []; },
    commit() { for (const effect of pending) effect(); },
    react: {
      ...React,
      useCallback: (fn) => fn,
      useMemo: (fn) => fn(),
      useState(initial) {
        const i = cursor++;
        if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
        return [slots[i], (next) => { slots[i] = typeof next === "function" ? next(slots[i]) : next; }];
      },
      useLayoutEffect: noop,
      useEffect(effect, deps) {
        const i = cursor++;
        if (!slots[i] || deps.some((value, j) => !Object.is(value, slots[i][j]))) pending.push(effect);
        slots[i] = deps;
      },
    },
  };
}

function nodes(tree) {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!tree || typeof tree !== "object") return [];
  return [tree, ...nodes(tree.props?.children)];
}
const text = (tree) => {
  if (Array.isArray(tree)) return tree.map(text).join("");
  if (typeof tree === "string") return tree;
  return tree?.props ? text(tree.props.children) : "";
};
const button = (tree, label) => {
  const result = nodes(tree).find((node) => node.type === "button" && text(node) === label);
  assert.ok(result, `missing button ${label}`);
  return result;
};

test("legacy plugins navigation normalizes to Settings/plugins, including history and no-record", () => {
  const f = fixture();
  f.get().setPage("plugins");
  assert.equal(f.get().page, "settings");
  assert.equal(f.get().settingsTab, "plugins");
  assert.equal(f.get().navStack.at(-1).page, "settings");
  assert.equal(f.get().navStack.at(-1).settingsTab, "plugins");
  f.get().navBack();
  assert.equal(f.get().page, "chat");
  assert.equal(f.get().activeSessionId, "fixture-session");
  f.get().navForward();
  assert.equal(f.get().page, "settings");
  assert.equal(f.get().settingsTab, "plugins");
  const stack = f.get().navStack;
  f.set({ settingsTab: "general", settingsAnchor: "old" });
  f.get().setPage("plugins", { record: false });
  assert.equal(f.get().navStack, stack);
  assert.equal(f.get().settingsTab, "plugins");
  assert.equal(f.get().settingsAnchor, null);
  f.set({ navStack: [{ page: "plugins" }, { page: "chat" }], navIndex: 1 });
  f.get().navBack();
  assert.equal(f.get().page, "settings");
  assert.equal(f.get().settingsTab, "plugins");
  f.set({ navStack: [{ page: "chat" }, { page: "plugins" }], navIndex: 0, settingsTab: "general" });
  f.get().navForward();
  assert.equal(f.get().page, "settings");
  assert.equal(f.get().settingsTab, "plugins");
});

test("settings history restores plugins and About across chat round trips", () => {
  for (const enterPlugins of [
    (state) => state.setPage("plugins"),
    (state) => state.setSettingsTab("plugins"),
    (state) => state.setPage("settings"),
  ]) {
    const f = fixture();
    f.set({ settingsTab: "plugins" });
    enterPlugins(f.get());
    f.get().setPage("chat");
    assert.equal(f.get().activeSessionId, "fixture-session");
    f.get().setSettingsTab("about");
    f.get().setPage("chat");
    const stack = f.get().navStack;
    assert.equal(stack.length, 5);
    for (const [page, tab] of [["settings", "about"], ["chat"], ["settings", "plugins"], ["chat"]]) {
      f.get().navBack();
      assert.equal(f.get().page, page);
      if (tab) assert.equal(f.get().settingsTab, tab);
      assert.equal(f.get().activeSessionId, "fixture-session");
    }
    for (const [page, tab] of [["settings", "plugins"], ["chat"], ["settings", "about"], ["chat"]]) {
      f.get().navForward();
      assert.equal(f.get().page, page);
      if (tab) assert.equal(f.get().settingsTab, tab);
      assert.equal(f.get().activeSessionId, "fixture-session");
    }
    assert.equal(f.get().navStack, stack);
    assert.equal(f.get().navIndex, 4);
  }
});

test("in-settings tab history is distinct, deduplicates repeats and legacy history never loops", () => {
  const f = fixture();
  f.get().setSettingsTab("plugins");
  f.get().setSettingsTab("about");
  f.get().setSettingsTab("about");
  assert.equal(f.get().navStack.length, 3);
  f.get().navBack();
  assert.equal(f.get().settingsTab, "plugins");
  f.get().navForward();
  assert.equal(f.get().settingsTab, "about");
  const legacyStack = [{ page: "chat", sessionId: "fixture-session" }, { page: "plugins" }, { page: "settings", settingsTab: "about" }];
  f.set({ navStack: legacyStack, navIndex: 2 });
  for (let i = 0; i < 3; i++) {
    f.get().navBack();
    assert.equal(f.get().page, "settings");
    assert.equal(f.get().settingsTab, "plugins");
    assert.equal(f.get().navIndex, 1);
    f.get().navBack();
    assert.equal(f.get().page, "chat");
    assert.equal(f.get().activeSessionId, "fixture-session");
    f.get().navForward();
    assert.equal(f.get().page, "settings");
    assert.equal(f.get().settingsTab, "plugins");
    f.get().navForward();
    assert.equal(f.get().settingsTab, "about");
    assert.equal(f.get().navIndex, 2);
  }
  assert.equal(f.get().navStack, legacyStack);
});

test("real Settings rail renders embedded management, preserves extension destinations and exits to chat", async () => {
  const f = fixture();
  const h = hooks();
  const extension = { ref: "fixture:scenic", label: "Fixture scenery", keywords: [], icon: "palette" };
  const { SettingsPage } = load("features/settings/SettingsPage.tsx", {
    "../voice/live/useVoicePlugin": { useVoicePlugin: () => false },
    react: h.react,
    "react-i18next": { useTranslation: () => ({ t: (key) => key }) },
    "../../stores/app-store": { useAppStore: f.store },
    "../../lib/settings-search": { visibleSettingsNav, isSettingsDestinationHidden: () => false, SETTINGS_NAV_GROUP_LABELS: {} },
    "../../lib/plugin-view-icons": { pluginViewIcon: () => "FixtureIcon" },
    "../../components/ui": { cx: (...args) => args.filter(Boolean).join(" "), Button: "Button", Badge: "Badge" },
    "../../lib/api": { api: { listPluginScenicThemesDestinations: async () => [extension], onPluginChanged: () => noop } },
  });
  const oldWindow = globalThis.window;
  globalThis.window = { piDesktop: { platform: "win32" } };
  try {
    const render = () => { h.begin(); const tree = SettingsPage(); h.commit(); return tree; };
    render();
    await Promise.resolve();
    let tree = render();
    button(tree, "nav.plugins").props.onClick();
    tree = render();
    assert.equal(f.get().page, "settings");
    assert.equal(f.get().settingsTab, "plugins");
    assert.ok(nodes(tree).some((node) => node.type === "PluginsPage" && node.props.embedded === true));
    button(tree, extension.label).props.onClick();
    tree = render();
    assert.ok(nodes(tree).some((node) => node.type === "PluginScenicThemesDestination" && node.props.destination === extension));
    assert.ok(!button(tree, "nav.plugins").props.className.includes("active"));
    button(tree, "nav.plugins").props.onClick();
    tree = render();
    assert.ok(!nodes(tree).some((node) => node.type === "PluginScenicThemesDestination"));
    // Search/menu navigation to the SAME underlying tab must also clear scenery.
    button(tree, extension.label).props.onClick();
    render();
    f.get().setPage("plugins");
    render();
    tree = render();
    assert.ok(nodes(tree).some((node) => node.type === "PluginsPage"));
    button(tree, extension.label).props.onClick();
    render();
    f.get().setSettingsTab("about");
    render();
    tree = render();
    assert.ok(!nodes(tree).some((node) => node.type === "PluginScenicThemesDestination"));
    nodes(tree).find((node) => node.props?.["data-nav"] === "back-to-app").props.onClick();
    assert.equal(f.get().page, "chat");
    assert.equal(f.get().activeSessionId, "fixture-session");
  } finally { globalThis.window = oldWindow; }
});

test("embedded PluginsPage retains installed/market panels, update and install actions and dialogs", () => {
  const calls = [];
  const model = {
    t: (key) => key, tab: "installed", stats: { total: 1, updates: 1 }, plugins: [{}],
    installedQuery: "", filteredInstalled: [{}], market: [],
    setTab: (tab) => { model.tab = tab; }, setHeaderMenu: noop,
    applyAutoUpdates: () => calls.push("update"),
    refreshMarket: () => calls.push("refresh"),
    overflowActions: [{ key: "installPackage", run: () => calls.push("install") }],
  };
  const { PluginsPage } = load("pages/PluginsPage.tsx", {
    "../features/plugins/usePluginsPage": { usePluginsPage: () => model },
    "../components/ui": { cx: (...args) => args.filter(Boolean).join(" "), Button: "Button", TooltipButton: "TooltipButton" },
  });
  let tree = PluginsPage({ embedded: true });
  assert.ok(!nodes(tree).some((node) => /thread-scroll|page-frame/.test(node.props?.className ?? "")));
  for (const type of ["InstalledPluginsPanel", "PluginDetailSheet", "PluginDialogs"]) {
    assert.ok(nodes(tree).some((node) => node.type === type));
  }
  // The update banner is gone: the card that owns the update carries the
  // action, so the page no longer exposes a page-wide update trigger.
  assert.ok(!nodes(tree).some((node) => text(node) === "plugins.applyAutoUpdates"));
  nodes(tree).find((node) => node.props?.["data-action"] === "installPackage").props.onClick();
  button(tree, "plugins.tabMarket").props.onClick();
  tree = PluginsPage({ embedded: true });
  assert.ok(nodes(tree).some((node) => node.type === "MarketplacePanel"));
  nodes(tree).find((node) => text(node) === "plugins.refreshMarket" && node.props.onClick).props.onClick();
  assert.deepEqual(calls, ["install", "refresh"]);
});

test("settings search discovers plugins and shell has no independent plugin page/footer entry", () => {
  assert.ok(visibleSettingsNav(false).some((entry) => entry.id === "plugins"));
  for (const query of ["nav.plugins", "plugins.installPackage", "plugins.tabMarket", "settings.groupExtensions"]) {
    assert.ok(searchSettings(query, (key) => key).some((hit) => hit.tab === "plugins"));
  }
  assert.doesNotMatch(read("components/Sidebar.tsx"), /IconPlug|data-nav="plugins"|const (?:canNavBack|navBack) =/);
  const shell = read("features/app/AppShell.tsx");
  assert.doesNotMatch(shell, /<PluginsPage|pages\/PluginsPage/);
  assert.match(shell, /page === "settings" \|\| page === "plugins"/);
});

test("actual AppShell redirects a restored plugins value without rendering General or standalone plugins", () => {
  const f = fixture();
  f.set({ page: "plugins", pluginViews: [] });
  const h = hooks();
  const guard = load("features/plugin-pages/use-plugin-page-guard.ts", {
    react: h.react,
    "@asterdesk/shared": { sidebarViews },
    "../../stores/app-store": { useAppStore: f.store },
  });
  const { AppShell } = load("features/app/AppShell.tsx", {
    react: { ...h.react, lazy: () => "LazyPage" },
    "../../stores/app-store": { useAppStore: f.store },
    "../../components/ui": { cx: (...args) => args.filter(Boolean).join(" ") },
    "../plugin-pages/use-plugin-page-guard": guard,
    "./useAppShellRuntime": { useAppShellRuntime: () => ({ ready: true, page: f.get().page, t: (key) => key }) },
  });
  h.begin();
  const pending = AppShell();
  assert.ok(nodes(pending).some((node) => node.type === "RoutePending"));
  assert.ok(!nodes(pending).some((node) => node.type === "LazyPage"));
  h.commit();
  assert.equal(f.get().page, "settings");
  assert.equal(f.get().settingsTab, "plugins");
  assert.equal(f.get().navStack.length, 1);
  h.begin();
  const settings = AppShell();
  h.commit();
  assert.ok(nodes(settings).some((node) => node.type === "LazyPage"));
  assert.ok(!nodes(settings).some((node) => node.type === "Sidebar"));
});
