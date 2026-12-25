import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import test from "node:test";
import ts from "typescript";
import { IPC } from "@asterdesk/shared";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { api } = await import("../src/lib/api.ts");
const { pluginWorkPanelTab } = await import("../src/lib/work-panel-tabs.ts");
const { createWorkPanelSlice, switchWorkPanelSession } = await import("../src/stores/slices/work-panel-slice.ts");
const tab = pluginWorkPanelTab("fixture", "notes");
const { pluginViewPageKey } = await import("../src/lib/plugin-view-context.ts");
const source = readFileSync(new URL("../src/components/workpanel/PluginViewTab.tsx", import.meta.url), "utf8");
const code = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
} }).outputText;

// Exercise the real tab effects, work-panel store and renderer bridge. Commit
// effects after assigning the placeholder ref, with controlled IPC completion.
function fixture(t, scope, onOpen) {
  const calls = [], slots = [], effects = [], listeners = new Set();
  const previous = globalThis.window;
  globalThis.window = {
    piDesktop: {
      invoke: async (channel, payload) => {
        calls.push([channel, payload]);
        if (channel === IPC.invoke.pluginViewOpen) await onOpen?.(payload);
        return { ok: true };
      },
      on: (channel, listener) => {
        assert.equal(channel, IPC.event.pluginChanged);
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    addEventListener() {}, removeEventListener() {},
  };
  let state = {
    activeSessionId: "A", workPanelOpen: false, workPanelTabs: [], workPanelContexts: {},
    pluginViews: [{ ref: tab.resource, scope }], workspace: { path: "/stale" },
    sessions: [
      { id: "A", projectPath: "/one" }, { id: "B", projectPath: "/one/" },
      { id: "C", projectPath: "/two" }, { id: "temp" }, { id: "remote:x:y", source: "remote" },
    ],
  };
  const slice = createWorkPanelSlice({
    get: () => state,
    set: (update) => { state = { ...state, ...(typeof update === "function" ? update(state) : update) }; },
    isSessionSelectionPending: () => false,
  });
  Object.assign(state, slice);
  let index, pending;
  const react = {
    useRef(value) { return slots[index++] ??= { current: value }; },
    useState(value) {
      const slot = slots[index++] ??= { value };
      return [slot.value, next => { slot.value = next; }];
    },
    useEffect(fn, deps) {
      const i = index++;
      if (!effects[i] || deps.some((dep, n) => dep !== effects[i].deps[n])) {
        pending.push({ i, deps, fn });
      }
    },
  };
  const jsx = (type, props) => ({ type, props });
  const modules = {
    react, "react/jsx-runtime": { jsx, jsxs: jsx }, "react-i18next": { useTranslation: () => ({ t: key => key }) },
    "../../lib/api": { api }, "../../lib/plugin-view-icons": { pluginViewIcon: () => null },
  };
  const component = {};
  new Function("require", "exports", "ResizeObserver", "requestAnimationFrame", "cancelAnimationFrame", code)(
    id => modules[id] ?? {}, component, class { observe() {} disconnect() {} }, () => 1, () => {},
  );
  function unmount() {
    effects.forEach(effect => effect.cleanup?.());
    slots.length = effects.length = 0;
  }
  t.after(() => { unmount(); globalThis.window = previous; });
  function render(blocked = false) {
    index = 0;
    pending = [];
    const sessionId = state.activeSessionId;
    const pageKey = pluginViewPageKey(scope, sessionId, state);
    const result = component.PluginViewTab({
      pluginId: "fixture", viewId: "notes", title: "Notes", tabId: tab.id, scope, pageKey, sessionId, blocked,
    });
    const child = result.props.children.props;
    if (child.ref) child.ref.current = { closest: () => null };
    for (const { i } of pending) effects[i]?.cleanup?.();
    for (const { i, deps, fn } of pending) effects[i] = { deps, cleanup: fn() };
    return child;
  }
  return {
    calls, render, unmount, slice,
    change: () => listeners.forEach(fn => fn({ pluginId: "fixture" })),
    async move(id, projectPath) {
      state.sessions = state.sessions.map(row => row.id === id ? { ...row, projectPath } : row);
      render();
      await new Promise(resolve => setImmediate(resolve));
      return render();
    },
    async select(id) {
      state = { ...state, ...switchWorkPanelSession(state, id), activeSessionId: id };
      slice.openWorkPanelTab(tab);
      render();
      await new Promise(resolve => setImmediate(resolve));
      return render();
    },
  };
}

const { pluginViewOpen: open, pluginViewSetVisible: visibility, pluginViewClose: close } = IPC.invoke;
const events = calls => calls.map(([channel, payload]) => [channel, payload.sessionId, payload.visible]);

test("project pages reuse a project, rebind its guest owner and switch projects without sending paths", async t => {
  const f = fixture(t, "project");
  await f.select("A");
  assert.equal((await f.select("B"))["data-guest-session"], "B");
  await f.select("C");
  f.unmount();
  assert.deepEqual(events(f.calls), [
    [open, "A", undefined], [visibility, "A", true], [visibility, "A", false],
    [visibility, "B", true], [visibility, "B", false], [open, "C", undefined],
    [visibility, "C", true], [visibility, "C", false],
  ]);
  for (const [, payload] of f.calls) {
    assert.equal(payload.tabId, tab.id);
    assert.ok(!("projectPath" in payload));
  }
});

test("session views reopen in another chat, hide on collapse and close only the addressed tab", async t => {
  const f = fixture(t, "session");
  await f.select("A");
  await f.select("B");
  f.slice.collapseWorkPanel();
  f.unmount();
  assert.deepEqual(events(f.calls), [
    [open, "A", undefined], [visibility, "A", true], [visibility, "A", false],
    [open, "B", undefined], [visibility, "B", true], [visibility, "B", false],
  ]);
  f.slice.closeWorkPanelTab(tab.id);
  assert.deepEqual(f.calls.at(-1), [close, { pluginId: "fixture", viewId: "notes", tabId: tab.id, sessionId: "B" }]);
});

test("a late session open failure cannot hide a newer session or show a stale page", async t => {
  const delayed = Promise.withResolvers();
  const f = fixture(t, "session", ({ sessionId }) => sessionId === "A" ? delayed.promise : undefined);
  await f.select("A");
  await f.select("B");
  delayed.reject(new Error("session removed"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.render()["data-guest-session"], "B");
  assert.deepEqual(events(f.calls), [[open, "A", undefined], [open, "B", undefined], [visibility, "B", true]]);
});

test("plugin reload reattaches a shared project page with the latest session owner", async t => {
  const f = fixture(t, "project");
  await f.select("A");
  await f.select("B");
  f.calls.length = 0;
  f.change();
  await new Promise(resolve => setImmediate(resolve));
  f.render();
  assert.deepEqual(events(f.calls).filter(([channel, , visible]) => channel === open || visible), [
    [open, "B", undefined], [visibility, "B", true],
  ]);
});

test("invalid scope contexts render localized empty states without addressing another page", async t => {
  const project = fixture(t, "project");
  assert.equal((await project.select("temp")).body, "settings.selectProjectFirst");
  project.slice.closeWorkPanelTab(tab.id);
  assert.deepEqual(project.calls, []);
  assert.equal(pluginViewPageKey("project", undefined, { workspace: { path: "/workspace" } }), "project:/workspace");
  assert.equal(pluginViewPageKey("project", undefined, {}), null);
  assert.equal(pluginViewPageKey("session", undefined, {}), null);
});

test("remote and unknown sessions cannot open a local session page; switching back recovers", async t => {
  const f = fixture(t, "session");
  for (const id of ["remote:x:y", "unknown"]) {
    assert.equal((await f.select(id)).body, "errors.noActiveSession");
    f.slice.closeWorkPanelTab(tab.id);
  }
  assert.deepEqual(f.calls, []);
  await f.select("temp");
  assert.deepEqual(events(f.calls), [[open, "temp", undefined], [visibility, "temp", true]]);
});

for (const scope of [undefined, "global"]) test(`legacy global view (${scope}) remains available without a project`, async t => {
  const f = fixture(t, scope);
  await f.select("temp");
  f.render(true);
  f.unmount();
  assert.deepEqual(events(f.calls).slice(0, 3), [
    [open, "temp", undefined], [visibility, "temp", true], [visibility, "temp", false],
  ]);
});

test("a session moved to a different project reopens after main releases the old page", async t => {
  const f = fixture(t, "session");
  await f.select("A");
  f.calls.length = 0;
  await f.move("A", "/one/");
  assert.deepEqual(f.calls, []);
  await f.move("A", "/two");
  assert.deepEqual(events(f.calls), [
    [visibility, "A", false], [open, "A", undefined], [visibility, "A", true],
  ]);
  for (const [, payload] of f.calls) assert.ok(!("projectPath" in payload));
});

test("a pending project open cannot strand the next chat if the old session disappears", async t => {
  const delayed = Promise.withResolvers();
  const f = fixture(t, "project", ({ sessionId }) => sessionId === "A" ? delayed.promise : undefined);
  await f.select("A");
  await f.select("B");
  delayed.reject(new Error("session removed"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.render()["data-guest-session"], "B");
  assert.deepEqual(events(f.calls), [[open, "A", undefined], [open, "B", undefined], [visibility, "B", true]]);
});
