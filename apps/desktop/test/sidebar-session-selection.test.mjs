import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import React from "react";
import ts from "typescript";

const src = fileURLToPath(new URL("../src/", import.meta.url));
const noop = () => {};
const deferredPromise = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const flush = () => new Promise((done) => setImmediate(done));
const message = (id) => ({ id, role: "user", content: `fixture ${id}` });
const summary = (id, projectPath = null) => ({
  id, projectPath, title: id, mode: "code", providerId: "fixture", modelId: "fixture",
  messageCount: 1, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
});
const detail = (id, messages = [message(id)]) => ({ session: { ...summary(id), messages } });

// Execute the actual TS modules/JSX handlers, not a regex or a copy of the
// selection algorithm. Only platform/UI boundaries are mocked; all fixtures
// are synthetic and no Electron IPC, persistence or user data is accessed.
function loader(mocks) {
  const cache = new Map();
  function load(path) {
    if (cache.has(path)) return cache.get(path);
    const exports = {};
    cache.set(path, exports);
    const code = ts.transpileModule(readFileSync(path, "utf8"), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
      fileName: path,
    }).outputText;
    new Function("require", "exports", code)((id) => {
      const mock = mocks(id, path);
      if (mock !== undefined) return mock;
      if (id === "@asterdesk/shared") return load(resolve(src, "../../../packages/shared/src/index.ts"));
      if (!id.startsWith(".")) return createRequire(path)(id);
      const base = resolve(dirname(path), id.replace(/\.js$/, ".ts"));
      const file = [base, `${base}.ts`, `${base}.tsx`, resolve(base, "index.ts")].find(existsSync);
      assert.ok(file, `unresolved ${id} from ${path}`);
      return load(file);
    }, exports);
    return exports;
  }
  return load;
}

function fixture(assistantIds = []) {
  let state = {
    sessions: [summary("old"), summary("a"), summary("b")],
    activeSessionId: "old", page: "chat", messages: [message("old")],
    retainedSessionIds: ["old"], retainedTranscripts: { old: [message("old")] },
    sessionHistory: {}, runningSessions: { old: true }, isRunning: true,
    agentStatuses: {}, sessionCompactions: {}, sessionTurnTimings: {},
    pendingPermissions: { old: [{ id: "permission" }] }, pendingAsks: {},
    sessionOutcomes: {}, sessionMeta: {}, projectMeta: {}, projectCollapsed: {},
    sessionView: { sort: "updated", showArchived: false }, projectSort: "manual",
    openProjects: [], openProjectPaths: [], activeProjectPath: null, workspace: null,
    navStack: [{ page: "chat", sessionId: "old" }], navIndex: 0,
    pendingPlans: {}, planCheckpoints: {}, planningStates: {}, settings: {}, providers: [],
    pluginViews: [], workPanelTabs: [], workPanelContexts: {}, workPanelOpen: false,
    acknowledgeSessionOutcome: async () => {}, resetWorkPanelContext: noop,
    canNavBack: () => false, version: null,
  };
  const reads = [], projects = [], toasts = [], selections = [], snapshots = [];
  const requests = new Map(), projectRequests = new Map();
  let refreshRequest;
  const api = {
    assistantSnapshot: async () => ({sessions: assistantIds.map(sessionId => ({sessionId}))}),
    getSession: (id) => { reads.push(id); return requests.get(id).promise; },
    setProject: (path) => { projects.push(path); return projectRequests.get(path).promise; },
    getProject: () => refreshRequest.promise,
    clearProject: async () => ({}),
    pendingPlans: async () => ({ plans: [] }),
  };
  let hooks = [], hookIndex = 0;
  const useAppStore = (select) => select(state);
  useAppStore.getState = () => state;
  const load = loader((id, path) => {
    if (id.endsWith("/api")) return { api };
    if (id === "i18next") return { t: (key) => key };
    if (id.endsWith("/recent-projects")) return { rememberProject: noop };
    if (id === "react" && path.endsWith("Sidebar.tsx")) return {
      ...React, useEffect: noop, useCallback: (fn) => fn, useMemo: (fn) => fn(),
      useState: (initial) => {
        const index = hookIndex++;
        if (!(index in hooks)) hooks[index] = typeof initial === "function" ? initial() : initial;
        return [hooks[index], (next) => { hooks[index] = typeof next === "function" ? next(hooks[index]) : next; }];
      },
      useRef: (initial) => {
        const index = hookIndex++;
        return hooks[index] ??= { current: initial };
      },
    };
    if (id === "react-dom") return { createPortal: (children) => children };
    if (id === "react-i18next") return { useTranslation: () => ({ t: (key) => key }) };
    if (id.endsWith("/app-store")) return { useAppStore, isDefaultSessionTitle: () => false };
    if (id.endsWith("/useSessionHoverCard")) return { useSessionHoverCard: () => ({ card: null, show: noop, hide: noop, scheduleHide: noop, keepVisible: noop }) };
    if (id.endsWith("/use-armed-delete")) return { useArmedDelete: () => ({ armed: null, setArmed: noop }) };
    if (id.endsWith("/use-update-state")) return { useUpdateState: () => ({}) };
    if (path.endsWith("Sidebar.tsx") && (id.startsWith("./") || id.endsWith("/SessionHoverCard"))) {
      return new Proxy({ cx: (...names) => names.filter(Boolean).join(" ") }, { get: (obj, name) => obj[name] ?? (() => null) });
    }
  });
  const get = () => state;
  const set = (next) => { state = { ...state, ...(typeof next === "function" ? next(state) : next) }; snapshots.push(state); };
  useAppStore.setState = set;
  const { createSessionRuntime } = load(resolve(src, "stores/runtime/session-runtime.ts"));
  const { createSessionSlice } = load(resolve(src, "stores/slices/session-slice.ts"));
  const { createProjectSlice } = load(resolve(src, "stores/slices/project-slice.ts"));
  const runtime = createSessionRuntime({ get, set });
  Object.assign(state, createSessionSlice({
    get, set, runtime, decorateSessions: (sessions) => sessions,
    withoutRecordKey: (record, key) => Object.fromEntries(Object.entries(record).filter(([id]) => id !== key)),
    sessionModeForPlanningState: () => "code", openPlanArtifact: noop,
    rememberSessionCompactions: (id, session) => set(s => ({ sessionCompactions: { ...s.sessionCompactions, [id]: session?.compactions ?? [] } })),
  }), createProjectSlice({
    get, set, runtime, manualSessionTitles: new Set(),
    withProjectDisplayName: (workspace) => workspace,
    promoteProjectPath: (paths, path) => [path, ...paths.filter((item) => item !== path)],
    upsertWorkspace: (all, workspace) => [workspace, ...all.filter((item) => item.path !== workspace.path)],
    persistCurrentSidebar: noop,
  }));
  const select = state.selectSession;
  state.selectSession = (id, opts) => {
    const promise = select(id, opts);
    selections.push(promise);
    return promise;
  };
  state.showToast = (text, options) => toasts.push({ text, ...options });
  const { Sidebar } = load(resolve(src, "components/Sidebar.tsx"));
  const nodes = () => {
    hookIndex = 0;
    const found = [];
    const walk = (node) => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!React.isValidElement(node)) return;
      found.push(node);
      walk(node.props.children);
    };
    walk(Sidebar({ width: 250, onWidthChange: noop, onToggle: noop }));
    return found;
  };
  const row = (id) => nodes().find((node) => node.props["data-sidebar-session-row"] === id);
  const main = (id) => row(id).props.children.find((node) => node?.props?.className === "thread-item-main");
  return { get, set, runtime, reads, projects, toasts, selections, snapshots, row, main, nodes, api, load,
    request: (id) => { const d = deferredPromise(); requests.set(id, d); return d; },
    project: (path) => { const d = deferredPromise(); projectRequests.set(path, d); return d; },
    refresh: () => refreshRequest = deferredPromise(),
  };
}

// Browser globals are deliberately inert/in-memory. This is handler/store
// coverage, not a claim about native Chromium hit testing or GUI validation.
globalThis.window = { setTimeout, clearTimeout, innerWidth: 1200, innerHeight: 800 };
globalThis.document = {
  body: {},
  documentElement: { dataset: { theme: "light" } },
  querySelector: () => null,
  hasFocus: () => true,
};
globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };
const clickEvent = (control = false) => ({
  target: { closest: () => control ? {} : null },
  currentTarget: { getBoundingClientRect: () => ({ top: 0, right: 100, bottom: 24 }), querySelector: () => null },
  preventDefault: noop, stopPropagation: noop,
});

test("first title click shares focus prefetch, marks selection immediately and completes once", async () => {
  const f = fixture(), pending = f.request("a");
  f.main("a").props.onFocus();
  f.main("a").props.onClick(clickEvent());
  assert.equal(f.get().selectingSessionId, "a");
  assert.match(f.row("a").props.className, /\bactive\b/);
  assert.equal(f.main("a").props["aria-current"], "page");
  assert.equal(f.get().activeSessionId, "a", "cold load reveals the destination pane immediately");
  assert.deepEqual(f.get().messages, [], "do not paint the previous session in the new pane");
  assert.deepEqual(f.reads, ["a"]);
  pending.resolve(detail("a"));
  await Promise.all(f.selections);
  assert.equal(f.get().activeSessionId, "a");
  assert.equal(f.get().selectingSessionId, undefined);
  assert.equal(f.get().retainedSessionIds[0], "a");
  assert.equal(f.get().runningSessions.old, true);
  assert.equal(f.get().pendingPermissions.old[0].id, "permission");
  assert.ok(f.runtime.sessionTranscriptCache.has("old"));
});

test("row gutter selects once, while bubbled main/menu/rename controls do not select", async () => {
  const f = fixture(), pending = f.request("a");
  for (const action of ["main", "menu", "rename"]) {
    f.row("a").props.onClick(clickEvent(true));
    assert.equal(f.selections.length, 0, action);
  }
  f.row("a").props.onClick(clickEvent());
  assert.equal(f.selections.length, 1);
  assert.equal(f.get().selectingSessionId, "a");
  pending.resolve(detail("a"));
  await Promise.all(f.selections);
  assert.equal(f.get().activeSessionId, "a");
});

test("real menu and rename handlers do not navigate; drag start/end do not select", () => {
  const f = fixture();
  const menu = f.row("a").props.children.find((node) => node?.props?.className === "sidebar-row-actions").props.children;
  let stopped = false;
  menu.props.onClick({ ...clickEvent(true), stopPropagation: () => { stopped = true; } });
  assert.equal(stopped, true);
  const rename = f.nodes().find((node) => node.props["data-action"] === "rename-session");
  assert.ok(rename);
  rename.props.onClick(clickEvent(true));
  assert.equal(f.selections.length, 0);
  const event = { dataTransfer: { setData: noop }, preventDefault: noop };
  f.row("a").props.onDragStart(event);
  assert.equal(event.dataTransfer.effectAllowed, "move");
  f.row("a").props.onDragEnd();
  assert.equal(f.selections.length, 0);
});

test("running warm session switches synchronously and same-active reselect retains its pane", async () => {
  const f = fixture(), pending = f.request("a"), live = [message("live")];
  f.set({ runningSessions: { old: true, a: true }, retainedTranscripts: { ...f.get().retainedTranscripts, a: live } });
  assert.equal(f.row("a").props.draggable, false);
  let prevented = false;
  f.row("a").props.onDragStart({ preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  f.main("a").props.onClick(clickEvent());
  assert.equal(f.get().activeSessionId, "a");
  assert.equal(f.get().messages, live);
  assert.equal(f.get().isRunning, true);
  const panes = f.get().retainedSessionIds;
  f.main("a").props.onClick(clickEvent());
  assert.equal(f.get().retainedSessionIds, panes);
  pending.resolve(detail("a", []));
  await Promise.all(f.selections);
  assert.equal(f.get().retainedSessionIds, panes);
  assert.deepEqual(f.get().messages, live);
  assert.equal(f.get().runningSessions.old, true);
  assert.equal(f.get().runningSessions.a, true);
});

test("rapid A then B wins even with out-of-order detail and subsequent prefetch", async () => {
  const f = fixture(), a = f.request("a"), b = f.request("b");
  f.main("a").props.onClick(clickEvent());
  f.main("b").props.onClick(clickEvent());
  f.main("a").props.onFocus();
  assert.equal(f.get().selectingSessionId, "b");
  b.resolve(detail("b"));
  await f.selections[1];
  a.resolve(detail("a"));
  await f.selections[0];
  assert.equal(f.get().activeSessionId, "b");
  assert.equal(f.get().retainedSessionIds[0], "b");
  assert.equal(f.get().selectingSessionId, undefined);
  assert.ok(f.runtime.sessionTranscriptCache.has("a"));
});

test("cross-project selection preserves panes and ignores an old project hover refresh", async () => {
  const f = fixture(), a = f.request("a"), project = f.project("D:/fixture-a"), refresh = f.refresh();
  f.set({ sessions: [summary("old", "D:/old"), summary("a", "D:/fixture-a")],
    activeProjectPath: "D:/old", workspace: { path: "D:/old", name: "old" },
    openProjectPaths: ["D:/old", "D:/fixture-a"] });
  const refreshing = f.get().refreshProject("D:/old");
  f.main("a").props.onClick(clickEvent());
  assert.equal(f.get().selectingSessionId, "a");
  await flush();
  assert.deepEqual(f.projects, ["D:/fixture-a"]);
  project.resolve({ workspace: { path: "D:/fixture-a", name: "a" } });
  a.resolve(detail("a"));
  await Promise.all(f.selections);
  refresh.resolve({ workspace: { path: "D:/old", name: "stale" } });
  await refreshing;
  assert.equal(f.get().activeProjectPath, "D:/fixture-a");
  assert.equal(f.get().activeSessionId, "a");
  assert.ok(f.get().retainedSessionIds.includes("old"));
  assert.equal(f.get().runningSessions.old, true);
});

test("failed detail reports the actual error and retains the previous transcript snapshot", async () => {
  const f = fixture(), pending = f.request("a");
  f.main("a").props.onFocus();
  f.main("a").props.onClick(clickEvent());
  pending.reject(new Error("fixture read failed"));
  await Promise.allSettled(f.selections);
  await flush();
  assert.deepEqual(f.toasts, [{ text: "fixture read failed", variant: "error" }]);
  assert.equal(f.get().selectingSessionId, undefined);
  assert.equal(f.get().activeSessionId, "a");
  assert.deepEqual(f.get().retainedTranscripts.old, [message("old")]);
});

test("rapid cross-project clicks reveal B without waiting for workspace alignment", async () => {
  const f = fixture(), a = f.request("a"), b = f.request("b");
  const projectA = f.project("D:/a"), projectB = f.project("D:/b");
  f.set({ sessions: [summary("old"), summary("a", "D:/a"), summary("b", "D:/b")],
    openProjectPaths: ["D:/a", "D:/b"] });
  f.main("a").props.onClick(clickEvent());
  await flush();
  f.main("b").props.onClick(clickEvent());
  b.resolve(detail("b"));
  a.resolve(detail("a"));
  projectA.resolve({ workspace: { path: "D:/a", name: "a" } });
  await f.selections[0];
  await f.selections[1];
  assert.equal(f.get().selectingSessionId, undefined);
  assert.equal(f.get().activeSessionId, "b");
  await flush();
  assert.deepEqual(f.projects, ["D:/a", "D:/b"]);
  projectB.resolve({ workspace: { path: "D:/b", name: "b" } });
  await f.selections[1];
  await flush();
  assert.equal(f.get().activeSessionId, "b");
  assert.equal(f.get().activeProjectPath, "D:/b");
  assert.equal(f.get().retainedSessionIds[0], "b");
  assert.deepEqual(f.toasts, []);
});

test("background workspace failure does not discard the selected conversation", async () => {
  const f = fixture(), a = f.request("a"), project = f.project("D:/a");
  f.set({ sessions: [summary("old"), summary("a", "D:/a")], openProjectPaths: ["D:/a"] });
  f.main("a").props.onClick(clickEvent());
  a.resolve(detail("a"));
  await flush();
  project.reject(new Error("fixture workspace failed"));
  await Promise.allSettled(f.selections);
  await flush();
  assert.deepEqual(f.toasts, []);
  assert.equal(f.get().selectingSessionId, undefined);
  assert.equal(f.get().activeSessionId, "a");
  assert.equal(f.get().activeProjectPath, null);
  assert.deepEqual(f.get().messages, [message("a")]);
  assert.equal(f.get().runningSessions.old, true);
});

for (const cold of [false, true]) {
  test(`assistant navigation preserves workspace and never registers its internal directory (cold=${cold})`, async () => {
    const f = fixture(["assistant"]);
    const internal="C:/profile/assistant/workspace";
    const existing={path:"D:/user-project"};
    f.set({sessions:cold ? [] : [summary("assistant",internal)],activeProjectPath:existing.path,workspace:existing,openProjectPaths:[existing.path]});
    const request=f.request("assistant");
    const selected=f.get().selectSession("assistant");
    request.resolve({session:{...summary("assistant",internal),messages:[message("hello")]}});
    await selected; await flush(); await flush();
    assert.equal(f.get().activeSessionId,"assistant");
    assert.deepEqual(f.projects,[]);
    assert.equal(f.get().activeProjectPath,existing.path);
    assert.deepEqual(f.get().openProjectPaths,[existing.path]);
  });
}


test("assistant restart selects its fresh identity without pinning configured shared defaults", async () => {
  const f = fixture(["a"]), pending = f.request("a"), configurations = [];
  const unbound = { ...summary("a"), mode: "agent", providerId: undefined, modelId: undefined, permissionMode: "ask", thinkingLevel: "off" };
  const settings = { defaultProviderId: "default", defaultModelId: "chosen" };
  const values = new Map();
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) } });
  try {
    f.set({ sessions: [unbound], settings, providers: [{ id: "default", models: [{ id: "chosen" }] }],
      configureActiveSession: async config => { configurations.push(config); },
      refreshSessions: async () => {}, setPage: page => f.set({ page }), forgetRetiredAssistantSessions: noop,
    });
    f.api.configureSession = async (...args) => { configurations.push(args); };
    f.api.assistantRestart = async () => ({ sessionId: "a", retiredSessionIds: ["old"] });
    f.api.assistantSnapshot = async () => ({ primarySessionId: "a", sessions: [{ sessionId: "a" }] });
    f.api.getSettings = async () => settings;
    const { createAssistantRestartAttempt } = f.load(resolve(src, "lib/assistant-restart.ts"));
    const restarting = createAssistantRestartAttempt().run();
    pending.resolve({ session: { ...unbound, messages: [] } });
    await restarting; await flush();
    assert.equal(f.get().activeSessionId, "a");
    assert.deepEqual(configurations, [], "neither active-session nor direct configuration is sent");
    assert.equal(f.get().sessions[0].providerId, undefined);
    assert.equal(f.get().sessions[0].modelId, undefined);
    assert.equal(f.get().sessions[0].permissionMode, "ask");
    assert.deepEqual(f.get().settings, settings);
  } finally { if (previousStorage === undefined) delete globalThis.localStorage; else Object.defineProperty(globalThis, "localStorage", previousStorage); }
});

test("ordinary selection still durably pins the shared default for an unbound session", async () => {
  const f = fixture(), pending = f.request("a"), configurations = [];
  const unbound = { ...summary("a"), mode: "agent", providerId: undefined, modelId: undefined, permissionMode: "ask", thinkingLevel: "off" };
  f.set({ sessions: [unbound], settings: { defaultProviderId: "default", defaultModelId: "chosen" },
    providers: [{ id: "default", models: [{ id: "chosen" }] }],
    configureActiveSession: async config => { configurations.push(config); },
  });
  const selecting = f.get().selectSession("a");
  pending.resolve({ session: { ...unbound, messages: [] } });
  await selecting; await flush();
  assert.deepEqual(configurations, [{ mode: "agent", providerId: "default", modelId: "chosen", thinkingLevel: "off" }]);
  assert.equal(f.get().sessions[0].providerId, "default");
  assert.equal(f.get().sessions[0].modelId, "chosen");
  assert.equal(f.get().sessions[0].permissionMode, "ask");
});


test('cold selection publishes the checkpoint before exposing history as ready',async()=>{
 const f=fixture();const request=f.request('a');const pending=f.get().selectSession('a');
 assert.equal(f.get().selectingSessionId,'a');assert.equal(f.get().messages.length,0);
 const checkpoint={id:'cp',generation:30};
 request.resolve({session:{...detail('a').session,compactions:[checkpoint]}});await pending;
 const ready=f.snapshots.filter(s=>s.activeSessionId==='a'&&s.selectingSessionId===undefined);
 assert.ok(ready.length);assert.ok(ready.every(s=>s.sessionCompactions.a?.[0]?.generation===30));
});

 test("connecting source never owns cold sidebar selection while target reads are pending", async () => {
  const f = fixture();
  const pending = f.request("a");
  f.set({ runningSessions: { old: true }, agentStatuses: {
    old: { sessionId: "old", isRunning: true, phase: "starting" },
  } });
  f.main("a").props.onClick(clickEvent());
  assert.equal(f.get().activeSessionId, "a");
  assert.equal(f.get().runningSessions.old, true);
  assert.equal(f.get().selectingSessionId, "a");
  assert.deepEqual(f.get().messages, []);
  pending.resolve({ session: { session: f.get().sessions.find(s => s.id === "a"), messages: [message("target")] } });
  await flush();
  assert.equal(f.get().activeSessionId, "a");
  assert.equal(f.get().messages[0].id, "target");
});
