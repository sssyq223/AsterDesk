import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import ts from "typescript";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const shared = await import("../../../packages/shared/src/index.ts");
const { useAppStore: store } = await import("../src/stores/app-store.ts");
const { workPanelLayout } = await import("../src/lib/work-panel-resize.ts");
const code = ts.transpileModule(readFileSync(new URL("../src/features/app/usePluginViewLayout.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function fixture(t) {
  const views = [
    { pluginId: "fixture", viewId: "editor", ref: "fixture/editor", layout: "focus", sidebarEntry: true },
    { pluginId: "fixture", viewId: "wide", ref: "fixture/wide", layout: "wideSplit" },
    { pluginId: "fixture", viewId: "normal", ref: "fixture/normal", layout: "split" },
    { pluginId: "fixture", viewId: "shortcut", ref: "fixture/shortcut", placement: "sidebar", dockTarget: "editor" },
    { pluginId: "other", viewId: "shortcut", ref: "other/shortcut", placement: "sidebar", dockTarget: "editor" },
  ];
  store.setState({ ...store.getInitialState(), page: "chat", activeSessionId: "A", workPanelWidth: 480, pluginViews: views, sessions: [{ id: "A" }] }, true);
  const get = () => store.getState();
  const set = update => store.setState(update);
  const slots = [], effects = [], listeners = new Set();
  let index = 0, pending = [];
  const react = {
    useState(initial) {
      const slot = slots[index++] ??= { value: initial };
      return [slot.value, next => { slot.value = typeof next === "function" ? next(slot.value) : next; }];
    },
    useEffect(fn, deps) {
      const i = index++;
      if (!effects[i] || deps.some((value, n) => value !== effects[i].deps[n])) pending.push({ i, fn, deps });
    },
  };
  const previous = globalThis.window;
  globalThis.window = { piDesktop: { on(channel, listener) {
    assert.equal(channel, shared.IPC.event.pluginViewLayout); listeners.add(listener); return () => listeners.delete(listener);
  } } };
  t.after(() => { effects.forEach(effect => effect?.cleanup?.()); globalThis.window = previous; });
  const exports = {};
  new Function("require", "exports", code)(id => {
    if (id === "react") return react;
    if (id === "../../stores/app-store") return { useAppStore: selector => selector(get()) };
    if (id === "@asterdesk/shared") return shared;
    throw new Error(id);
  }, exports);
  const render = () => {
    index = 0; pending = [];
    const result = exports.usePluginViewLayout(get().workPanelOpen && get().page === "chat");
    for (const effect of pending) { effects[effect.i]?.cleanup?.(); effects[effect.i] = { ...effect, cleanup: effect.fn() }; }
    return result;
  };
  return { get, set, views, render, emit: event => [...listeners].forEach(listener => listener(event)), listeners };
}

test("sidebar editor and dockTarget use the real navigation/work-panel slices without a duplicate page", t => {
  const f = fixture(t);
  assert.deepEqual(shared.sidebarEntryViews(f.views).map(view => view.ref), ["fixture/editor", "fixture/shortcut", "other/shortcut"]);
  f.get().openPluginPage("fixture/shortcut");
  assert.equal(f.get().page, "chat"); assert.equal(f.get().workPanelOpen, true);
  assert.equal(f.get().workPanelTabs.length, 1); assert.equal(f.get().workPanelTabs[0].resource, "fixture/editor");
  f.get().openPluginPage("fixture/editor"); assert.equal(f.get().workPanelTabs.length, 1);
  f.get().openPluginPage("other/shortcut"); assert.equal(f.get().page, "pluginView");
  assert.equal(f.get().pluginViewRef, "other/shortcut");
});

test("opening focus, runtime edit/exit/trial and leaving the tab keep widths transient and restore sidebar preference", t => {
  const f = fixture(t); f.get().openPluginPage("fixture/editor");
  let result = f.render(); assert.equal(result.maximized, true); assert.equal(result.hideSidebar, true);
  f.emit({ ref: "fixture/editor", sessionId: "other", mode: "split" }); assert.equal(f.render().maximized, true);
  f.emit({ ref: "fixture/editor", sessionId: "A", mode: "edit", width: 620 }); result = f.render();
  assert.equal(result.maximized, false); assert.equal(result.hideSidebar, false); assert.equal(result.temporaryWidth, 620);
  assert.equal(f.get().workPanelWidth, 480);
  for (const mode of ["exit", "trial", "split"]) {
    f.emit({ ref: "fixture/editor", sessionId: "A", mode }); result = f.render();
    assert.equal(result.maximized, false); assert.equal(result.temporaryWidth, undefined);
  }
  result.toggle(); assert.equal(f.render().maximized, true);
  f.set({ activeSessionId: "B" }); result = f.render(); assert.equal(result.maximized, true);
  f.set({ workPanelOpen: false }); result = f.render(); assert.equal(result.maximized, undefined); assert.equal(result.hideSidebar, false); assert.equal(f.listeners.size, 0);
  assert.equal(f.get().workPanelWidth, 480);
});

test("wideSplit spends only temporary available width while preserving chat; split keeps the preference", t => {
  const f = fixture(t);
  f.get().openWorkPanelTab({ id: "wide", kind: "plugin", resource: "fixture/wide" });
  const result = f.render(); assert.equal(result.maximized, false); assert.equal(result.hideSidebar, true);
  const budget = workPanelLayout({ containerWidth: 1400, sidebarWidth: 280, sidebarCollapsed: result.hideSidebar, requestedPanelWidth: result.temporaryWidth });
  assert.equal(budget.mainWidth, 450); assert.equal(budget.panelWidth, 950); assert.equal(f.get().workPanelWidth, 480);
  f.get().openWorkPanelTab({ id: "normal", kind: "plugin", resource: "fixture/normal" });
  assert.equal(f.render().temporaryWidth, undefined); assert.equal(f.render().maximized, false);
});
