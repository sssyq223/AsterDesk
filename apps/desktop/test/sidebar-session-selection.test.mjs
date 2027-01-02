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
      // Resolve built shared UI modules directly in this CommonJS test harness.
      if (id.startsWith("@asterdesk/chat-ui/")) return createRequire(path)(resolve(src, "../../../packages/chat-ui/dist", `${id.slice("@asterdesk/chat-ui/".length)}.js`));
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
    transcriptViews: {}, pendingForkSessionIds: {},
    pendingPermissions: { old: [{ id: "permission" }] }, pendingAsks: {},
    plugins: [], sessionOutcomes: {}, sessionMeta: {}, projectMeta: {}, projectCollapsed: {}, pendingForkSessionIds: {},
    notifications: [], unreadNotificationCount: 0,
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
    assistantOpen: async () => ({ sessionId: assistantIds[0] ?? "a" }),
    markNotificationRead: async () => {},
    markAllNotificationsRead: async () => {},
    clearNotifications: async () => {},
    listNotifications: async () => ({ notifications: state.notifications, unreadCount: state.unreadNotificationCount }),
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
    // Nested subscription hooks must use the same rendering boundary as Sidebar.
    if (id === "react") return {
      ...React, useEffect: noop, useLayoutEffect: noop,
      useCallback: (fn) => fn, useMemo: (fn) => fn(),
      useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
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
  let onChange = noop;
  const set = (next) => {
    const previous = state;
    state = { ...state, ...(typeof next === "function" ? next(state) : next) };
    snapshots.push(state);
    onChange(state, previous);
  };
  useAppStore.setState = set;
  const { createSessionRuntime } = load(resolve(src, "stores/runtime/session-runtime.ts"));
  const { createSessionSlice } = load(resolve(src, "stores/slices/session-slice.ts"));
  const { createProjectSlice } = load(resolve(src, "stores/slices/project-slice.ts"));
  const { createCatalogSlice } = load(resolve(src, "stores/slices/catalog-slice.ts"));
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
  Object.assign(state, createCatalogSlice({
    get, set, sessionRuntime: runtime, catalogRuntime: {}, decorateSessions: (sessions) => sessions,
    withoutRecordKey: (record, key) => Object.fromEntries(Object.entries(record).filter(([id]) => id !== key)),
  }));
  const select = state.selectSession;
  state.selectSession = (id, opts) => {
    const promise = select(id, opts);
    selections.push(promise);
    return promise;
  };
  state.showToast = (text, options) => toasts.push({ text, ...options });
  const { Sidebar } = load(resolve(src, "components/Sidebar.tsx"));
  const { SidebarFamilies } = load(resolve(src, "features/sessions/SidebarFamilies.tsx"));
  const nodes = () => {
    hookIndex = 0;
    const found = [];
    const walk = (node) => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!React.isValidElement(node)) return;
      found.push(node);
      walk(node.type === SidebarFamilies ? SidebarFamilies(node.props) : node.props.children);
    };
    walk(Sidebar({ width: 250, onWidthChange: noop, onToggle: noop }));
    return found;
  };
  const row = (id) => nodes().find((node) => node.props["data-sidebar-session-row"] === id);
  const main = (id) => row(id).props.children.find((node) => node?.props?.className === "thread-item-main");
  return { get, set, runtime, reads, projects, toasts, selections, snapshots, row, main, nodes, api, load,
    connectTranscriptLifecycle: () => {
      const { createTranscriptReadingRuntime } = load(resolve(src, "stores/runtime/transcript-reading-runtime.ts"));
      const reading = createTranscriptReadingRuntime({ get, set }, (...args) => api.getSession(...args));
      onChange = (current, previous) => {
        reading.reconcile(current, previous);
        runtime.syncTranscriptProjection(current, previous);
      };
      return reading.actions;
    },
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

function expandProjects(f) {
  // These tests start with expanded folders. Clicking an inactive folder
  // would itself request a workspace switch before the session click.
  for (const path of f.get().openProjectPaths) f.get().setProjectCollapsed(path, false);
  const section = f.nodes().find(node => node.props["aria-controls"] === "sidebar-projects-content");
  if (!section.props["aria-expanded"]) section.props.onClick();
}

test("opening Projects stops at folders until the user expands a project", () => {
  const f = fixture();
  f.set({
    openProjectPaths: ["/project"],
    activeProjectPath: "/project",
    workspace: { path: "/project", name: "Project" },
    sessions: [summary("project-chat", "/project"), summary("standalone")],
  });
  const section = () => f.nodes().find(node => node.props["aria-controls"] === "sidebar-projects-content");
  const title = () => f.nodes().find(node => node.props["data-action"] === "toggle-project-collapse");
  const body = () => f.nodes().find(node => node.props.id === title().props["aria-controls"]);
  if (section().props["aria-expanded"]) section().props.onClick();
  assert.equal(section().props["aria-expanded"], false);
  section().props.onClick();
  assert.equal(section().props["aria-expanded"], true);
  assert.equal(title().props["aria-expanded"], false);
  assert.equal(body().props["aria-hidden"], true);
  assert.equal(body().props.inert, true);
  assert.ok(f.row("standalone"), "standalone history remains separate");
  assert.equal(f.row("project-chat"), undefined);

  title().props.onClick();
  assert.equal(title().props["aria-expanded"], true);
  assert.equal(body().props["aria-hidden"], false);
  assert.equal(body().props.inert, undefined);
  assert.ok(f.row("project-chat"));
  assert.equal(f.get().projectMeta["/project"].collapsed, false);
  section().props.onClick();
  section().props.onClick();
  assert.equal(title().props["aria-expanded"], true, "section folding preserves an explicit choice");
  title().props.onClick();
  assert.equal(body().props.inert, true);
  assert.equal(f.get().projectMeta["/project"].collapsed, true);

  f.set({ projectMeta: {}, projectCollapsed: {} });
  f.get().toggleProjectCollapsed("/project");
  assert.equal(title().props["aria-expanded"], true, "store toggle also expands the default-folded group");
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
  expandProjects(f);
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
  expandProjects(f);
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
  expandProjects(f);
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

// A hover prefetch caches the rows a warm reveal later paints. If it did not
// publish the checkpoint the cached rows belong to, the reveal committed the
// messages alone and the compaction rows landed one frame later, pushing every
// already-painted row up by their combined height.
test('prefetch publishes the checkpoint its cached rows belong to',async()=>{
 const f=fixture();const request=f.request('a');
 const pending=f.get().prefetchSession('a');
 const checkpoint={id:'cp',generation:30};
 request.resolve({session:{...detail('a').session,compactions:[checkpoint]}});
 await pending;
 assert.equal(f.get().sessionCompactions.a?.[0]?.generation,30);
 // The warm reveal must paint from that same snapshot: no later commit may be
 // the first one that carries the rows.
 const next=f.request('a');
 const warm=f.get().selectSession('a');
 const revealed=f.snapshots.filter(s=>s.activeSessionId==='a');
 assert.ok(revealed.length);
 assert.ok(revealed.every(s=>s.sessionCompactions.a?.[0]?.generation===30));
 next.resolve({session:{...detail('a').session,compactions:[checkpoint]}});
 await warm;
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

const report = (id, sessionId = "a", extra = {}) => ({
  id, sessionId, kind: "task.completed", sessionTitle: "Not an identity", turnId: `turn-${id}`,
  createdAt: "2026-11-01T12:00:00Z", readAt: null,
  assistantReport: { taskMessageId: `task-${id}`, callbackMessageId: `callback-${id}` }, ...extra,
});

test("report delivery dedupes IDs, read updates, replays and inbox refresh without navigation", async () => {
  const f = fixture(["a"]), row = report("one");
  assert.equal(f.get().receiveNotification(row), true, "native shares the initial announcement");
  assert.equal(f.get().receiveNotification(row), false, "native also suppresses replays");
  assert.equal(f.toasts.length, 1);
  assert.equal(f.toasts[0].notificationId, "one");
  assert.equal(f.toasts[0].duration, 0);
  assert.equal(f.get().activeSessionId, "old");
  await f.get().markNotificationRead("one");
  assert.equal(f.get().receiveNotification(row), false);
  assert.ok(f.get().notifications[0].readAt);
  assert.equal(f.get().receiveNotification(report("two", "a", { readAt: "read" })), false);
  f.api.listNotifications = async () => ({ notifications: [report("hydrated")], unreadCount: 1 });
  await f.get().refreshNotifications();
  assert.equal(f.get().receiveNotification(report("hydrated")), false);
  assert.equal(f.toasts.length, 1);
  await f.get().clearNotifications();
  f.get().receiveNotification(row);
  assert.equal(f.toasts.length, 1, "clearing the inbox does not replay popups");
});

test("report delivery auto-reads and suppresses popup when actively viewing the assistant session", async () => {
  const f = fixture(["a"]), reads = [];
  f.set({ page: "chat", activeSessionId: "a" });
  f.api.markNotificationRead = async id => { reads.push(id); return { ok: true }; };
  const prevDoc = globalThis.document;
  globalThis.document = { visibilityState: "visible", hasFocus: () => true };
  try {
    assert.equal(f.get().receiveNotification(report("live-viewing")), false);
    await flush();
    assert.equal(f.toasts.length, 0);
    assert.deepEqual(reads, ["live-viewing"]);
    assert.ok(f.get().notifications[0].readAt);
    assert.equal(f.get().unreadNotificationCount, 0);
  } finally {
    globalThis.document = prevDoc;
  }
});

test("acknowledgeVisibleAssistantReports clears unread reports on focus only for the active visible assistant session", async () => {
  const f = fixture(["a"]), reads = [];
  f.set({ page: "chat", activeSessionId: "a" });
  f.api.markNotificationRead = async id => { reads.push(id); return { ok: true }; };
  const prevDoc = globalThis.document;
  globalThis.document = { visibilityState: "visible", hasFocus: () => false };
  try {
    // Arrives while window is unfocused: stays unread and announces once.
    assert.equal(f.get().receiveNotification(report("unfocused-report")), true);
    assert.equal(f.get().unreadNotificationCount, 1);
    await f.get().acknowledgeVisibleAssistantReports();
    assert.deepEqual(reads, []);
    // Returning focus to the window while viewing the assistant clears it.
    globalThis.document = { visibilityState: "visible", hasFocus: () => true };
    await f.get().acknowledgeVisibleAssistantReports();
    assert.deepEqual(reads, ["unfocused-report"]);
    assert.equal(f.get().unreadNotificationCount, 0);
    // Reports for a different session stay unread when viewing another session.
    f.set({ activeSessionId: "old" });
    assert.equal(f.get().receiveNotification(report("other-session-report")), true);
    await f.get().acknowledgeVisibleAssistantReports();
    assert.deepEqual(reads, ["unfocused-report"]);
  } finally {
    globalThis.document = prevDoc;
  }
});

test("duplicate report toasts collapse into a single latest banner instead of stacking", () => {
  const f = fixture(["a"]);
  const { createInteractionSlice } = f.load(resolve(src, "stores/slices/interaction-slice.ts"));
  let seq = 0;
  let local = { toasts: [] };
  const slice = createInteractionSlice({
    get: () => local,
    set: (next) => { local = { ...local, ...(typeof next === "function" ? next(local) : next) }; },
    interactionRuntime: { nextToastId: () => `toast-${++seq}`, planResolutionRequests: new Map() },
    selectSession: async () => {},
  });
  slice.showToast("notifications.assistantReport", { notificationId: "r1", duration: 0 });
  slice.showToast("notifications.assistantReport", { notificationId: "r2", duration: 0 });
  assert.equal(local.toasts.length, 1);
  assert.equal(local.toasts[0].notificationId, "r2");
});

test("ordinary session selection never consumes assistant reports, even already selected and running", async () => {
  const f = fixture(["a"]), pending = f.request("a");
  f.set({ activeSessionId: "a", runningSessions: { a: true }, notifications: [report("report"), report("ordinary", "a", { assistantReport: undefined })], unreadNotificationCount: 2 });
  const selecting = f.get().selectSession("a");
  pending.resolve(detail("a")); await selecting; await flush();
  assert.equal(f.get().notifications.find(n => n.id === "report").readAt, null);
  assert.ok(f.get().notifications.find(n => n.id === "ordinary").readAt);
});

test("explicit report open acknowledges only its ID after durable detail, leaving in-flight arrivals unread", async () => {
  const f = fixture(["a"]), pending = f.request("a"), reads = [];
  f.api.markNotificationRead = async id => reads.push(id);
  f.get().receiveNotification(report("first"));
  const opening = f.get().openNotification("first");
  assert.deepEqual(reads, []);
  f.get().receiveNotification(report("during-load"));
  pending.resolve(detail("a")); await opening;
  assert.deepEqual(reads, ["first"]);
  assert.equal(f.get().notifications.find(n => n.id === "during-load").readAt, null);
});

for (const failure of ["load", "missing", "ack", "ack-false", "superseded"]) {
  test(`report remains unread on ${failure} opening`, async () => {
    const f = fixture(["a"]), pending = f.request("a");
    f.get().receiveNotification(report("first"));
    if (failure === "ack") f.api.markNotificationRead = async () => { throw Error("ack failed"); };
    if (failure === "ack-false") f.api.markNotificationRead = async () => ({ ok: false });
    const opening = f.get().openNotification("first");
    if (failure === "superseded") f.runtime.beginNavigationIntent();
    if (failure === "load") pending.reject(Error("load failed"));
    else pending.resolve(failure === "missing" ? {} : detail("a"));
    if (failure === "superseded") await opening;
    else await assert.rejects(opening);
    assert.equal(f.get().notifications[0].readAt, null);
    assert.equal(f.get().unreadNotificationCount, 1);
    assert.equal(f.toasts[0].notificationId, "first", "failed opening keeps the report action");
  });
}

test("assistant entry snapshots before identity loading and opens the report's registered session", async () => {
  const f = fixture(["b", "a"]), identity = deferredPromise(), pending = f.request("a");
  f.api.assistantOpen = () => identity.promise;
  f.get().receiveNotification(report("first"));
  f.get().receiveNotification(report("same-session"));
  f.get().receiveNotification(report("other-session", "b"));
  // Newest-first chooses a, and only a's preexisting reports may be acknowledged.
  f.set({ notifications: [report("first"), report("same-session"), report("other-session", "b")] });
  const opening = f.get().openAssistantSession();
  f.get().receiveNotification(report("during-identity"));
  identity.resolve({ sessionId: "b" }); await flush();
  f.get().receiveNotification(report("during-detail"));
  pending.resolve(detail("a")); await opening;
  assert.equal(f.get().activeSessionId, "a");
  assert.deepEqual(f.get().notifications.filter(n => n.readAt).map(n => n.id).sort(), ["first", "same-session"]);
  assert.equal(f.get().notifications.find(n => n.id === "other-session").readAt, null);
});

test("assistant entry cancelled during identity lookup cannot navigate or acknowledge", async () => {
  const f = fixture(["a"]), identity = deferredPromise();
  f.api.assistantOpen = () => identity.promise;
  f.get().receiveNotification(report("first"));
  const opening = f.get().openAssistantSession();
  f.runtime.beginNavigationIntent();
  identity.resolve({ sessionId: "a" }); await opening;
  assert.deepEqual(f.reads, []);
  assert.equal(f.get().activeSessionId, "old");
  assert.equal(f.get().notifications[0].readAt, null);
});

test("explicit mark-all remains available for reports", async () => {
  const f = fixture(["a"]);
  f.get().receiveNotification(report("first"));
  await f.get().markAllNotificationsRead();
  assert.ok(f.get().notifications[0].readAt);
  assert.equal(f.get().unreadNotificationCount, 0);
});

test("late inbox snapshot cannot erase a pushed report or poison announcement dedupe", async () => {
  const f = fixture(["a"]), pending = deferredPromise();
  f.api.listNotifications = () => pending.promise;
  const refresh = f.get().refreshNotifications();
  assert.equal(f.get().receiveNotification(report("pushed")), true);
  pending.resolve({ notifications: [report("stale-only")], unreadCount: 1 });
  await refresh;
  assert.deepEqual(f.get().notifications.map(n => n.id), ["pushed"]);
  assert.equal(f.get().unreadNotificationCount, 1);
  assert.equal(f.get().receiveNotification(report("pushed")), false);
  assert.equal(f.get().receiveNotification(report("stale-only")), true, "discarded snapshots cannot seed native/toast dedupe");
});

for (const startDuringAck of [false, true]) {
  test(`late inbox snapshot cannot resurrect a read report (refresh during ack=${startDuringAck})`, async () => {
    const f = fixture(["a"]), pending = deferredPromise(), ack = deferredPromise();
    f.get().receiveNotification(report("read"));
    f.api.listNotifications = () => pending.promise;
    f.api.markNotificationRead = () => ack.promise;
    let refresh;
    if (!startDuringAck) refresh = f.get().refreshNotifications();
    const reading = f.get().markNotificationRead("read");
    if (startDuringAck) refresh = f.get().refreshNotifications();
    ack.resolve({ ok: true }); await reading;
    pending.resolve({ notifications: [report("read")], unreadCount: 1 }); await refresh;
    assert.ok(f.get().notifications[0].readAt);
    assert.equal(f.get().unreadNotificationCount, 0);
    assert.equal(f.get().receiveNotification(report("read")), false);
    assert.equal(f.toasts.length, 1);
  });
}

for (const newestFirst of [false, true]) {
  test(`only newest inbox refresh commits (newest resolves first=${newestFirst})`, async () => {
    const f = fixture(["a"]), older = deferredPromise(), newer = deferredPromise();
    f.api.listNotifications = () => older.promise;
    const oldRefresh = f.get().refreshNotifications();
    f.api.listNotifications = () => newer.promise;
    const newRefresh = f.get().refreshNotifications();
    const finishOld = async () => { older.resolve({ notifications: [report("stale")], unreadCount: 1 }); await oldRefresh; };
    const finishNew = async () => { newer.resolve({ notifications: [report("current", "a", { readAt: "read" })], unreadCount: 0 }); await newRefresh; };
    if (newestFirst) { await finishNew(); await finishOld(); }
    else { await finishOld(); assert.deepEqual(f.get().notifications, []); await finishNew(); }
    assert.deepEqual(f.get().notifications.map(n => n.id), ["current"]);
    assert.equal(f.get().unreadNotificationCount, 0);
    assert.equal(f.get().receiveNotification(report("current")), false);
    assert.equal(f.get().receiveNotification(report("stale")), true);
  });
}

for (const action of ["markAllNotificationsRead", "clearNotifications"]) {
  test(`late inbox snapshot cannot undo explicit ${action}`, async () => {
    const f = fixture(["a"]), pending = deferredPromise();
    f.get().receiveNotification(report("one"));
    f.api.listNotifications = () => pending.promise;
    const refresh = f.get().refreshNotifications();
    await f.get()[action]();
    pending.resolve({ notifications: [report("one")], unreadCount: 1 }); await refresh;
    assert.equal(f.get().unreadNotificationCount, 0);
    if (action === "clearNotifications") assert.deepEqual(f.get().notifications, []);
    else assert.ok(f.get().notifications[0].readAt);
  });
}


for (const refreshWhileAway of [false, true]) {
  test(`first bounded page advance retains the preceding reply across a running session switch (away=${refreshWhileAway})`, async () => {
    const f = fixture();
    const reading = f.connectTranscriptLifecycle();
    const { transcriptViewMessages } = f.load(resolve(src, "lib/transcript-reading.ts"));
    const oldAI = { ...message("oldAI"), role: "assistant", status: "complete" };
    const currentUser = { ...message("currentUser"), status: "complete" };
    const stream = { ...message("stream"), role: "assistant", status: "streaming", content: "current partial" };
    const live = [oldAI, currentUser, stream];
    f.set({ messages: live, sessionHistory: { old: { messageStart: 40, hasMoreBefore: true } } });
    const other = f.request("a");
    const away = f.get().selectSession("a");
    other.resolve(detail("a")); await away;
    const pending = f.request("old");
    const latest = { session: { ...summary("old"), messages: [currentUser], messageStart: 41, hasMoreBefore: true } };
    if (refreshWhileAway) {
      const refresh = f.runtime.loadSessionDetail("old", { conversationLimit: 10 });
      pending.resolve(latest); await refresh;
    }
    const start = f.snapshots.length;
    const back = f.get().selectSession("old");
    pending.resolve(latest); await back;
    const visible = (s) => transcriptViewMessages(s.messages, s.transcriptViews.old);
    for (const state of f.snapshots.slice(start).filter(s => s.activeSessionId === "old")) {
      assert.deepEqual(visible(state).map(m => m.id), ["oldAI", "currentUser", "stream"], "every publication, including paint-ahead, keeps the prior reply");
      assert.equal(visible(state).at(-1).content, "current partial");
    }
    assert.deepEqual(f.get().messages.map(m => m.id), ["currentUser", "stream"], "canonical/model input remains bounded");
    assert.deepEqual(f.runtime.sessionTranscriptCache.get("old").map(m => m.id), ["currentUser", "stream"]);
    assert.deepEqual(f.get().transcriptViews.old.messages.map(m => m.id), ["oldAI", "currentUser"], "only retired prefix and shared boundary are retained");
    assert.equal(f.get().transcriptViews.old.messageStart, 40);
    const calls = [];
    f.api.getSession = async (id, options) => {
      calls.push(options);
      return { session: { ...summary(id), messages: [message("earlier"), oldAI], messageStart: 30, messageEnd: 41, hasMoreBefore: true } };
    };
    await reading.loadTranscriptPage("old", "before");
    assert.equal(calls[0].messageBefore, 40, "older paging uses the original physical cursor");
    assert.equal(calls[0].conversationLimit, 10);
    assert.equal(calls[0].historyByteBudget, undefined);
    assert.equal(calls[0].historyRecordBudget, undefined);
    assert.deepEqual(visible(f.get()).map(m => m.id), ["earlier", "oldAI", "currentUser", "stream"]);
    f.set({ messages: [currentUser, { ...stream, status: "complete", content: "current partial completed" }], runningSessions: {} });
    assert.equal(visible(f.get()).at(-1).status, "complete");
    f.set({ messages: [currentUser] });
    assert.equal(f.get().transcriptViews.old, undefined, "real deletion still invalidates the reading view");
  });
}


for (const running of [true, false]) {
  test(`eleven displayed groups are reused until the physical latest page arrives (running=${running})`, async () => {
    const f = fixture();
    const reading = f.connectTranscriptLifecycle();
    const { transcriptViewMessages } = f.load(resolve(src, 'lib/transcript-reading.ts'));
    const rows = Array.from({ length: 10 }, (_, i) => [
      { ...message(`u${i}`), status: 'complete' },
      { ...message(`a${i}`), role: 'assistant', status: 'complete' },
    ]).flat();
    f.set({ messages: rows, sessionHistory: { old: { messageStart: 40, hasMoreBefore: true } } });
    const live = [...rows, { ...message('u10'), status: 'complete' },
      { ...message('a10'), role: 'assistant', status: running ? 'streaming' : 'complete' }];
    f.set({ messages: live, runningSessions: running ? { old: true } : {} });
    const other = f.request('a');
    const away = f.get().selectSession('a'); other.resolve(detail('a')); await away;
    const pending = f.request('old');
    const start = f.snapshots.length;
    const back = f.get().selectSession('old');
    const visible = (s) => transcriptViewMessages(s.messages, s.transcriptViews.old);
    assert.deepEqual(visible(f.get()).map(m => m.id), live.map(m => m.id), 'first synchronous frame keeps the retired oldest group');
    assert.equal(f.get().transcriptViews.old, undefined, 'warm reuse needs no synthetic local page retirement');
    assert.equal(f.get().sessionHistory.old.messageStart, 40, 'warm reuse keeps its known physical start');
    assert.equal(f.runtime.sessionTranscriptCache.get('old').filter(m => m.role === 'user').length, 11);
    const latest = live.slice(2).map(m => m.id === 'a1'
      ? { ...m, content: 'fixture', displayTruncated: true } : m);
    pending.resolve({ session: { ...summary('old'), messages: latest, messageStart: 97, hasMoreBefore: true } });
    await back;
    for (const s of f.snapshots.slice(start).filter(s => s.activeSessionId === 'old')) {
      assert.deepEqual(visible(s).map(m => m.id), live.map(m => m.id));
    }
    assert.equal(f.get().sessionHistory.old.messageStart, 97);
    assert.equal(f.get().transcriptViews.old.messageStart, 40);
    const calls = [];
    f.api.getSession = async (id, options) => {
      calls.push(options);
      return { session: { ...summary(id), messages: [message('earlier')], messageStart: 20, hasMoreBefore: true } };
    };
    await reading.loadTranscriptPage('old', 'before');
    assert.equal(calls[0].messageBefore, 40);
  });
}


for (const withView of [false, true]) {
  for (const prefetch of [false, true]) {
    test(`warm same-window preview preserves hydrated bodies (view=${withView}, prefetch=${prefetch})`, async () => {
      const f = fixture();
      f.connectTranscriptLifecycle();
      const { transcriptViewMessages } = f.load(resolve(src, "lib/transcript-reading.ts"));
      const full = { ...message("reply"), role: "assistant", status: "complete",
        createdAt: "2026-01-01T00:00:00Z", activeRevision: 1, content: "x".repeat(70000), model: "old" };
      const prompt = { ...message("prompt"), status: "complete" };
      const rows = [prompt, full, { ...full, id: "same-text-distinct-id" }];
      f.set({ runningSessions: {}, messages: rows, sessionHistory: { old: { messageStart: 100, hasMoreBefore: true } } });
      if (withView) f.set({ transcriptViews: { old: { messages: [message("reading-old"), prompt],
        messageStart: 80, hasMoreBefore: true, hasMoreAfter: false, focus: null, loading: null } } });
      const awayRequest = f.request("a");
      const away = f.get().selectSession("a"); awayRequest.resolve(detail("a")); await away;
      const pending = f.request("old");
      const incoming = rows.map(row => row.role === "assistant"
        ? { ...row, content: row.content.slice(0, 65536), displayTruncated: true, model: "latest" } : row);
      const response = { session: { ...summary("old"), messages: incoming, messageStart: 100, hasMoreBefore: true } };
      const start = f.snapshots.length;
      if (prefetch) {
        const loading = f.runtime.loadSessionDetail("old", { conversationLimit: 10, contentLimit: 65536 });
        pending.resolve(response);
        const loaded = await loading;
        assert.equal(loaded.session.messages[1].content.length, 70000, "returned detail and precache agree");
        assert.equal(f.runtime.sessionTranscriptCache.get("old")[1].content.length, 70000);
      }
      const back = f.get().selectSession("old"); pending.resolve(response); await back;
      for (const state of f.snapshots.slice(start).filter(s => s.activeSessionId === "old")) {
        assert.equal(state.messages[1].content.length, 70000, "no short publication before final commit");
        assert.equal(Boolean(state.transcriptViews.old), withView);
        const visible = transcriptViewMessages(state.messages, state.transcriptViews.old);
        assert.equal(visible.some(row => row.id === "reading-old"), withView);
      }
      assert.deepEqual(f.get().messages.map(row => row.id), rows.map(row => row.id), "same-text rows remain distinct; canonical count stays bounded");
      assert.equal(f.get().messages[1].displayTruncated, false);
      assert.equal(f.get().messages[1].model, "latest", "only body and truncation flag come from hydration");
      assert.equal(incoming[1].displayTruncated, true, "API payload is not mutated");
      assert.equal(f.reads.length, prefetch ? 3 : 2, "no extra history request");
    });
  }
}

for (const variant of ["delete", "edit", "revision", "role", "createdAt", "streaming", "mismatch", "already-preview", "window", "no-window"]) {
  test(`warm preview rejects unproven hydration: ${variant}`, async () => {
    const f = fixture();
    f.connectTranscriptLifecycle();
    const full = { ...message("reply"), role: "assistant", status: "complete",
      createdAt: "2026-01-01T00:00:00Z", activeRevision: 1, content: "x".repeat(70000),
      ...(variant === "already-preview" ? { displayTruncated: true } : {}) };
    const prompt = message("prompt");
    f.set({ runningSessions: {}, messages: [prompt, full], sessionHistory: { old: { messageStart: 100, hasMoreBefore: true } } });
    f.set({ transcriptViews: { old: { messages: [message("reading-old"), prompt],
      messageStart: 80, hasMoreBefore: true, hasMoreAfter: false, focus: null, loading: null } } });
    const awayRequest = f.request("a");
    const away = f.get().selectSession("a"); awayRequest.resolve(detail("a")); await away;
    const preview = { ...full, content: full.content.slice(0, 65536), displayTruncated: true };
    if (variant === "edit") { preview.content = "edited"; preview.displayTruncated = false; }
    if (variant === "revision") preview.activeRevision = 2;
    if (variant === "role") preview.role = "user";
    if (variant === "createdAt") preview.createdAt = "2026-02-01T00:00:00Z";
    if (variant === "streaming") preview.status = "streaming";
    if (variant === "mismatch") preview.content = "different prefix";
    const incoming = variant === "delete" ? [prompt] : [prompt, preview];
    const pending = f.request("old"), back = f.get().selectSession("old");
    pending.resolve({ session: { ...summary("old"), messages: incoming, hasMoreBefore: true,
      ...(variant === "no-window" ? {} : { messageStart: variant === "window" ? 99 : 100 }) } });
    await back;
    assert.deepEqual(f.get().messages, incoming, "incoming rows and metadata remain authoritative");
    assert.deepEqual(f.runtime.sessionTranscriptCache.get("old"), incoming);
    assert.equal(f.get().transcriptViews.old, undefined, "real rewrite/deletion still retires history");
  });
}


// Rust truncate_display_text counts Unicode scalar values, including the marker.
const hostDisplayMarker = "\n\n[truncated for display; the full content remains in the transcript]";
const hostPreview = (body, limit = 65536) => Array.from(body).slice(0, limit - hostDisplayMarker.length).join("") + hostDisplayMarker;
for (const variant of ["ascii", "unicode", "nonprefix", "marker-only", "revision", "revision-root", "missing-root", "partial-marker", "tool", "tool-bare", "native-tool", "tool-fields", "thinking", "empty-thinking", "error"]) {
  test(`warm Host-marked preview: ${variant}`, async () => {
    const f = fixture();
    f.connectTranscriptLifecycle();
    const full = { ...message("reply"), role: "assistant", status: "complete", activeRevision: 1, revisionRootId: "root-original",
      createdAt: "2026-01-01T00:00:00Z", content: (variant === "unicode" ? "🙂" : "x").repeat(70000) };
    if (variant === "native-tool") full.role = "tool";
    const prompt = message("prompt");
    f.set({ runningSessions: {}, messages: [prompt, full], sessionHistory: { old: { messageStart: 100, hasMoreBefore: true } } });
    f.set({ transcriptViews: { old: { messages: [message("reading-old"), prompt], messageStart: 80,
      hasMoreBefore: true, hasMoreAfter: false, focus: null, loading: null } } });
    const other = f.request("a"), away = f.get().selectSession("a"); other.resolve(detail("a")); await away;
    const preview = { ...full, content: hostPreview(full.content), displayTruncated: true };
    assert.equal(Array.from(preview.content).length, 65536, "Host limit includes complete marker and counts Unicode scalars");
    if (variant === "nonprefix") preview.content = "not the body" + hostDisplayMarker;
    if (variant === "marker-only") preview.content = hostDisplayMarker;
    if (variant === "revision") preview.activeRevision = 2;
    if (variant === "revision-root") preview.revisionRootId = "root-replaced";
    if (variant === "missing-root") delete preview.revisionRootId;
    if (variant === "partial-marker") preview.content = preview.content.slice(0, -1);
    if (variant.startsWith("tool")) preview.toolCalls = [{ id: "tool", name: "read", args: "preview args", result: "preview result" }];
    if (variant === "tool-bare") preview.content = full.content.slice(0, 65536);
    if (variant === "native-tool" || variant === "tool-fields") {
      delete preview.toolCalls;
      preview.toolArgs = { path: "preview" };
      preview.toolResult = { content: "preview result" };
      preview.content = full.content.slice(0, 65536);
    }
    if (variant === "thinking") preview.thinking = "preview thinking" + hostDisplayMarker;
    if (variant === "empty-thinking") preview.thinking = "";
    if (variant === "error") preview.error = { message: "preview error" };
    const pending = f.request("old"), back = f.get().selectSession("old");
    pending.resolve({ session: { ...summary("old"), messages: [prompt, preview], messageStart: 100, hasMoreBefore: true } });
    await back;
    const bodyMatches = !["nonprefix", "marker-only", "revision", "revision-root", "missing-root", "partial-marker"].includes(variant);
    if (bodyMatches) {
      const otherFieldsNeedHydration = variant !== "ascii" && variant !== "unicode";
      const expected = { ...preview, content: full.content, displayTruncated: otherFieldsNeedHydration };
      assert.deepEqual(f.get().messages[1], expected, "restore only body; incoming metadata and other-field hydration remain authoritative");
      assert.ok(f.get().transcriptViews.old, "legal Host preview is not a rewrite");
      assert.deepEqual(f.runtime.sessionTranscriptCache.get("old")[1], expected);
      // A body restored while the aggregate flag remains true must also survive
      // the next page read; the flag alone is not body completeness provenance.
      const againRequest = f.request("old"), again = f.get().selectSession("old");
      againRequest.resolve({ session: { ...summary("old"), messages: [prompt, preview], messageStart: 100, hasMoreBefore: true } });
      await again;
      assert.deepEqual(f.get().messages[1], expected);
      assert.ok(f.get().transcriptViews.old);
    } else {
      assert.deepEqual(f.get().messages[1], preview, "unproven identity/body remains authoritative");
      assert.equal(f.get().messages[1].displayTruncated, true);
      assert.equal(f.get().transcriptViews.old, undefined, "real rewrite retires reading history");
    }
  });
}

for (const change of ["same", "append", "revision", "delete"]) {
  test(`warm multipage A-B-A revalidation: ${change}`, async () => {
    const f = fixture();
    const reading = f.connectTranscriptLifecycle();
    const { transcriptViewMessages } = f.load(resolve(src, "lib/transcript-reading.ts"));
    const rows = Array.from({ length: 30 }, (_, i) => [
      { ...message(`u${i}`), status: "complete", activeRevision: 1 },
      { ...message(`a${i}`), role: "assistant", status: "complete", activeRevision: 1 },
    ]).flat();
    f.set({ runningSessions: {}, messages: rows.slice(40),
      sessionHistory: { old: { messageStart: 40, hasMoreBefore: true } } });
    const calls = [];
    f.api.getSession = async (id, options) => {
      calls.push({ id, ...options });
      return { session: { ...summary(id), messages: rows.slice(options.messageBefore - 20, options.messageBefore),
        messageStart: options.messageBefore - 20, hasMoreBefore: options.messageBefore > 20 } };
    };
    await reading.loadTranscriptPage("old", "before");
    await reading.loadTranscriptPage("old", "before");
    const loaded = f.get().transcriptViews.old;
    assert.equal(loaded.messageStart, 0);
    assert.equal(loaded.hasMoreBefore, false);
    f.api.getSession = async (id, options) => {
      calls.push({ id, ...options });
      return detail(id);
    };
    await f.get().selectSession("a");
    const pending = deferredPromise();
    f.api.getSession = (id, options) => { calls.push({ id, ...options }); return pending.promise; };
    const start = f.snapshots.length;
    const back = f.get().selectSession("old");
    assert.equal(f.get().activeSessionId, "old");
    assert.equal(f.get().transcriptViews.old, loaded, "reuse the loaded reading range during deferred revalidation");
    const warmLoading = f.get().selectingSessionId;
    const fresh = rows.slice(change === "append" ? 42 : 40).map(row => ({ ...row }));
    if (change === "append") fresh.push(message("new-user"), { ...message("new-answer"), role: "assistant" });
    if (change === "revision") fresh[2].activeRevision = 2;
    if (change === "delete") fresh.splice(2, 1);
    // Deliberately unchanged summary: it is not proof that a page is fresh.
    pending.resolve({ session: { ...summary("old"), messages: fresh,
      messageStart: change === "append" ? 42 : 40, hasMoreBefore: true } });
    await back;
    const visible = state => transcriptViewMessages(state.messages, state.transcriptViews.old);
    if (change === "same" || change === "append") {
      for (const state of f.snapshots.slice(start).filter(s => s.activeSessionId === "old")) {
        assert.ok(visible(state).length >= rows.length, "a verified latest page must never discard loaded history");
        assert.equal(state.transcriptViews.old?.messageStart, 0);
        assert.equal(state.transcriptViews.old?.hasMoreBefore, false);
        assert.equal(state.transcriptViews.old?.loading, null);
      }
      assert.deepEqual(visible(f.get()).map(row => row.id), [...rows, ...(change === "append" ? fresh.slice(-2) : [])].map(row => row.id));
      await reading.loadTranscriptPage("old", "before");
      assert.equal(calls.length, 4, "two explicit history reads, B and one background A read; no repeat pagination");
      assert.equal(warmLoading, undefined, "warm selection is ready, not a second foreground load");
    } else {
      assert.equal(f.get().transcriptViews.old, undefined, "authoritative rewrite retires old reading snapshots");
      assert.deepEqual(visible(f.get()), fresh);
      assert.equal(warmLoading, undefined, "warm selection is ready, not a second foreground load");
    }
    assert.ok(calls.every(call => call.historyByteBudget === undefined && call.historyRecordBudget === undefined));
    assert.equal(calls.at(-1).conversationLimit, 10);
  });
}

for (const change of ["append", "revision", "delete"]) {
  test(`late warm detail cannot overwrite a newer local ${change}`, async () => {
    const f = fixture();
    f.connectTranscriptLifecycle();
    const rows = [message("prompt"), { ...message("reply"), role: "assistant", status: "complete" }];
    f.set({ runningSessions: {}, messages: rows, sessionHistory: { old: { messageStart: 20, hasMoreBefore: true } } });
    const pending = f.request("old");
    const back = f.get().selectSession("old");
    const newer = change === "append" ? [...rows, message("new")]
      : change === "delete" ? rows.slice(0, 1) : [rows[0], { ...rows[1], activeRevision: 2 }];
    f.set({ messages: newer });
    pending.resolve({ session: { ...summary("old"), messages: rows, messageStart: 20, hasMoreBefore: true } });
    await back;
    assert.deepEqual(f.get().messages, newer);
    assert.deepEqual(f.runtime.sessionTranscriptCache.get("old"), newer);
  });
}

for (const rewrite of [false, true]) {
  test(`in-flight history page ownership across warm revalidation (rewrite=${rewrite})`, async () => {
    const f = fixture();
    const reading = f.connectTranscriptLifecycle();
    const rows = Array.from({ length: 20 }, (_, i) => message(`row${i}`));
    f.set({ runningSessions: {}, messages: rows, sessionHistory: { old: { messageStart: 40, hasMoreBefore: true } } });
    const page = deferredPromise(), latest = deferredPromise();
    const calls = [];
    f.api.getSession = (id, options) => {
      calls.push({ id, ...options });
      if (id === "a") return Promise.resolve(detail(id));
      return options.messageBefore === undefined ? latest.promise : page.promise;
    };
    const paging = reading.loadTranscriptPage("old", "before");
    const owner = f.get().transcriptViews.old.pageRequest;
    await f.get().selectSession("a");
    const back = f.get().selectSession("old");
    const fresh = [...rows.slice(2), message("new-tail")];
    if (rewrite) fresh[2] = { ...fresh[2], activeRevision: 2 };
    latest.resolve({ session: { ...summary("old"), messages: fresh, messageStart: 42, hasMoreBefore: true } });
    await back;
    assert.equal(f.get().transcriptViews.old?.pageRequest, rewrite ? undefined : owner);
    page.resolve({ session: { ...summary("old"), messages: [message("earlier")], messageStart: 20, hasMoreBefore: true } });
    await paging;
    const { transcriptViewMessages } = f.load(resolve(src, "lib/transcript-reading.ts"));
    const visible = transcriptViewMessages(f.get().messages, f.get().transcriptViews.old);
    assert.equal(visible.some(row => row.id === "earlier"), !rewrite);
    assert.equal(f.get().transcriptViews.old?.messageStart, rewrite ? undefined : 20);
    assert.equal(calls.filter(call => call.messageBefore !== undefined).length, 1);
  });
}

for (const change of ["append", "revision", "delete"]) {
  test(`background fresh page before warm reveal: ${change}`, async () => {
    const f = fixture();
    f.connectTranscriptLifecycle();
    const rows = Array.from({ length: 20 }, (_, i) => message(`row${i}`));
    f.set({ runningSessions: {}, messages: rows, sessionHistory: { old: { messageStart: 40, hasMoreBefore: true } },
      transcriptViews: { old: { messages: [message("earlier"), ...rows], messageStart: 20,
        hasMoreBefore: true, hasMoreAfter: false, focus: null, loading: null } } });
    f.api.getSession = async id => detail(id);
    await f.get().selectSession("a");
    const fresh = change === "append" ? [...rows.slice(2), message("new-tail")]
      : change === "delete" ? rows.slice(0, -1) : rows.map((row, i) => i === 3 ? { ...row, activeRevision: 2 } : row);
    f.api.getSession = async id => ({ session: { ...summary(id), messages: fresh,
      messageStart: change === "append" ? 42 : 40, hasMoreBefore: true } });
    await f.runtime.loadSessionDetail("old", { conversationLimit: 10 });
    const start = f.snapshots.length;
    await f.get().selectSession("old");
    const { transcriptViewMessages } = f.load(resolve(src, "lib/transcript-reading.ts"));
    for (const state of f.snapshots.slice(start).filter(s => s.activeSessionId === "old")) {
      const visible = transcriptViewMessages(state.messages, state.transcriptViews.old);
      assert.deepEqual(visible.map(row => row.id), (change === "append"
        ? [message("earlier"), ...rows, message("new-tail")] : fresh).map(row => row.id));
    }
  });
}


for (const snapshotFailure of [false, true]) {
  test('assistant entry bypasses a held work snapshot with verified open identities (failure=' + snapshotFailure + ')', async () => {
    const f = fixture(['b', 'a']), pending = f.request('a'), held = deferredPromise();
    f.api.assistantOpen = async () => ({sessionId: 'b', assistantSessionIds: ['b', 'a']});
    f.api.assistantSnapshot = () => held.promise;
    f.set({notifications: [report('worker', 'old'), report('first'), report('other', 'b')], unreadNotificationCount: 3});
    const opening = f.get().openAssistantSession();
    try {
      await flush();
      assert.deepEqual(f.reads, ['a'], 'transcript selection must start while work snapshot remains held');
      f.get().receiveNotification(report('during-load'));
      pending.resolve(detail('a'));
      await opening; // Work snapshot is still held, including background reads.
    } finally {
      if (snapshotFailure) held.reject(Error('work snapshot unavailable'));
      else held.resolve({primarySessionId:'b',sessions:[{sessionId:'b'},{sessionId:'a'}]});
      await held.promise.catch(() => {});
      pending.resolve(detail('a'));
      await opening;
    }
    assert.equal(f.get().activeSessionId, 'a');
    assert.deepEqual(f.get().notifications.filter(n => n.readAt).map(n => n.id), ['first']);
    assert.equal(f.get().notifications.find(n => n.id === 'during-load').readAt, null);
    assert.equal(f.get().notifications.find(n => n.id === 'worker').readAt, null);
  });
}

test('verified assistant entry still respects navigation cancellation before open resolves', async () => {
  const f = fixture(['b', 'a']), opened = deferredPromise();
  f.api.assistantOpen = () => opened.promise;
  f.get().receiveNotification(report('first'));
  const opening = f.get().openAssistantSession();
  f.runtime.beginNavigationIntent();
  opened.resolve({sessionId:'b',assistantSessionIds:['b','a']});
  await opening;
  assert.deepEqual(f.reads, []);
  assert.equal(f.get().activeSessionId, 'old');
  assert.equal(f.get().notifications[0].readAt, null);
});

test("a delayed page cannot remove a completed reply after reopening a cached unmounted session", async () => {
  const f = fixture();
  f.connectTranscriptLifecycle();
  const rows = [message("prompt"), { ...message("tool"), role: "tool", status: "complete" }];
  f.runtime.cacheSessionTranscript("a", rows);
  f.set({ runningSessions: {} });
  const pending = f.request("a");
  const opening = f.get().selectSession("a");
  assert.deepEqual(f.get().messages, rows);
  const completed = [...rows, { ...message("answer"), role: "assistant", status: "complete" }];
  f.set({ messages: completed, runningSessions: { a: true } });
  f.set({ runningSessions: {} });
  const start = f.snapshots.length;
  pending.resolve(detail("a", rows));
  await opening;
  assert.deepEqual(f.get().messages, completed);
  assert.deepEqual(f.runtime.sessionTranscriptCache.get("a"), completed);
  assert.ok(f.snapshots.slice(start).every(state => state.messages.at(-1)?.id === "answer"));
  assert.equal(f.get().selectingSessionId, undefined);
});

test("clamping an unmounted cache still allows the durable page to replace it", async () => {
  const f = fixture();
  f.connectTranscriptLifecycle();
  const rows = Array.from({ length: 30 }, (_, i) => message(String(i)));
  f.runtime.cacheSessionTranscript("a", rows);
  const pending = f.request("a");
  const opening = f.get().selectSession("a");
  assert.ok(f.get().messages.length < rows.length);
  const fresh = [message("replacement")];
  pending.resolve(detail("a", fresh));
  await opening;
  assert.deepEqual(f.get().messages, fresh);
  assert.deepEqual(f.runtime.sessionTranscriptCache.get("a"), fresh);
});

function wakeDeliveryFixture() {
  const f = fixture();
  const reading = f.connectTranscriptLifecycle();
  f.set({ runningSessions: {}, isRunning: false });
  const { createReminderDeliveryHandler } = f.load(resolve(src, "lib/assistant-reminder-delivery.ts"));
  const receive = createReminderDeliveryHandler({
    publish: delivery => f.get().receiveTranscriptDelivery(delivery),
    notify: () => assert.fail("idle delivery must not alert"),
  });
  return { ...f, receive, reading };
}

const wakeDelivery = (sessionId = "old", suffix = "one") => ({ sessionId, message: {
  id: `assistant-wake:${suffix}`, role: "assistant", status: "complete",
  content: `How is the desk now? ${suffix}`, createdAt: "2027-01-02T00:01:00Z",
} });
const selectionReadOptions = { conversationLimit: 10, contentLimit: 65536, toolContentLimit: 4096, foldedToolDetails: true };
const ids = rows => rows.map(row => row.id);

test("wake delivery survives a pre-delivery prefetch and every warm selection frame", async () => {
  const f = wakeDeliveryFixture();
  const rows = [message("owner"), { ...message("hydrated"), role: "assistant", status: "complete", content: "x".repeat(70000) }];
  const window = { messageStart: 40, hasMoreBefore: true, contentLimited: true };
  const view = { messages: [message("older"), rows[0]], messageStart: 20, hasMoreBefore: true, hasMoreAfter: false, focus: null, loading: null };
  f.set({ messages: rows, sessionHistory: { old: window } });
  f.set({ transcriptViews: { old: view } });
  assert.equal(f.get().transcriptViews.old, view, "establish the reading view after the authoritative fixture rewrite");
  const awayRequest = f.request("a"), away = f.get().selectSession("a");
  awayRequest.resolve(detail("a")); await away;
  const pending = f.request("old");
  const prefetched = f.runtime.loadSessionDetail("old", selectionReadOptions);
  const delivery = wakeDelivery();
  f.receive(delivery);
  const start = f.snapshots.length;
  const fresh = f.request("old");
  const back = f.get().selectSession("old");
  assert.deepEqual(ids(f.get().messages), [...ids(rows), delivery.message.id], "first warm frame must use the delivery-aware canonical cache");
  pending.resolve({ session: { ...summary("old"), messages: rows, ...window } });
  await flush();
  assert.ok(f.get().messages.some(row => row.id === delivery.message.id));
  fresh.resolve({ session: { ...summary("old"), messages: [...rows, delivery.message], ...window } });
  await Promise.all([prefetched, back]);
  const visible = state => f.load(resolve(src, "lib/transcript-reading.ts")).transcriptViewMessages(state.messages, state.transcriptViews.old);
  for (const state of f.snapshots.slice(start).filter(state => state.activeSessionId === "old")) {
    assert.ok(visible(state).some(row => row.id === delivery.message.id), "stale prefetch must never mask delivery");
    assert.equal(state.messages.find(row => row.id === "hydrated").content.length, 70000);
    assert.equal(state.sessionHistory.old.messageStart, 40);
    assert.equal(state.sessionHistory.old.hasMoreBefore, true);
    assert.equal(state.transcriptViews.old.messageStart, 20);
  }
  assert.deepEqual(ids(f.runtime.sessionTranscriptCache.get("old")), [...ids(rows), delivery.message.id]);
  assert.deepEqual(ids(f.get().retainedTranscripts.old), [...ids(rows), delivery.message.id]);
  assert.equal(f.get().selectingSessionId, undefined);
});

test("wake delivery keeps an unseen session cached without promoting a pane or page", async () => {
  const f = wakeDeliveryFixture();
  f.set({ page: "settings" });
  const before = f.get();
  const delivery = wakeDelivery("a");
  f.receive(delivery);
  assert.deepEqual(f.runtime.sessionTranscriptCache.get("a"), [delivery.message]);
  assert.equal(f.get().activeSessionId, "old");
  assert.equal(f.get().page, "settings");
  assert.equal(f.get().messages, before.messages);
  assert.equal(f.get().retainedTranscripts.a, undefined);
  assert.deepEqual(f.get().retainedSessionIds, ["old"]);
  assert.deepEqual(f.reads, []);
});

for (const sessionId of ["old", "a"]) {
  test(`wake delivery refreshes pre-delivery active/cold history without reselect (${sessionId})`, async () => {
    const f = wakeDeliveryFixture();
    const readOptions = [];
    const getSession = f.api.getSession;
    f.api.getSession = (id, options) => { readOptions.push(options); return getSession(id, options); };
    const pending = f.request(sessionId);
    const opening = f.get().selectSession(sessionId);
    const delivery = wakeDelivery(sessionId);
    f.receive(delivery);
    const expected = ids(f.get().messages);
    assert.ok(expected.includes(delivery.message.id));
    assert.deepEqual(ids(f.runtime.sessionTranscriptCache.get(sessionId)), expected);
    const fresh = f.request(sessionId);
    const start = f.snapshots.length;
    pending.resolve(detail(sessionId, [message("stale")]));
    await flush();
    assert.deepEqual(f.reads, [sessionId, sessionId], "delivery-revoked selection must automatically read fresh authoritative history");
    assert.deepEqual(readOptions, [selectionReadOptions, selectionReadOptions], "replacement must preserve the physical latest-page read options");
    assert.deepEqual(ids(f.get().messages), expected, "wake stays visible while replacement history is pending");
    assert.deepEqual(ids(f.runtime.sessionTranscriptCache.get(sessionId)), expected);
    const authoritative = [message("existing-older-owner"), message("existing-older-answer"), delivery.message];
    fresh.resolve({ session: { ...summary(sessionId), messages: authoritative, messageStart: 40, hasMoreBefore: true } });
    await opening;
    assert.deepEqual(f.get().messages, authoritative);
    assert.deepEqual(f.get().retainedTranscripts[sessionId], authoritative);
    assert.deepEqual(f.runtime.sessionTranscriptCache.get(sessionId), authoritative);
    assert.equal(f.get().sessionHistory[sessionId].messageStart, 40);
    assert.equal(f.get().sessionHistory[sessionId].hasMoreBefore, true);
    assert.equal(f.runtime.sessionHistoryCache.get(sessionId).messageStart, 40);
    assert.equal(f.runtime.sessionHistoryCache.get(sessionId).hasMoreBefore, true);
    assert.ok(f.snapshots.slice(start).every(state => state.messages.some(row => row.id === delivery.message.id)));
    assert.equal(f.get().selectingSessionId, undefined);
    assert.equal(f.selections.length, 1, "history recovery must not require a second user selection");
  });
}

test("wake delivery invalidates stale background detail even when it settles before selection", async () => {
  const f = wakeDeliveryFixture();
  f.runtime.cacheSessionTranscript("a", [message("owner")]);
  const stale = f.request("a"), prefetch = f.runtime.loadSessionDetail("a", selectionReadOptions);
  const delivery = wakeDelivery("a");
  f.receive(delivery);
  stale.resolve(detail("a", [message("owner")]));
  await prefetch;
  assert.deepEqual(ids(f.runtime.sessionTranscriptCache.get("a")), ["owner", delivery.message.id]);
  const fresh = f.request("a"), opening = f.get().selectSession("a");
  assert.deepEqual(ids(f.get().messages), ["owner", delivery.message.id]);
  fresh.resolve(detail("a", [message("owner"), delivery.message]));
  await opening;
});

for (const change of ["delete", "revision"]) {
  test(`wake delivery duplicate does not invalidate a future authoritative ${change} or pin old rows`, async () => {
    const f = wakeDeliveryFixture();
    const delivery = wakeDelivery();
    f.receive(delivery);
    const pending = f.request("old"), refresh = f.get().selectSession("old");
    f.receive({ ...delivery, message: { ...delivery.message }, recovered: true });
    const fresh = change === "delete" ? [message("durable-owner")]
      : [message("durable-owner"), { ...delivery.message, content: "Edited durable reply", activeRevision: 2 }];
    pending.resolve(detail("old", fresh));
    await refresh;
    assert.deepEqual(f.get().messages, fresh, "duplicate transport delivery must not fence this legitimate read");
    assert.deepEqual(f.runtime.sessionTranscriptCache.get("old"), fresh);
    const awayRequest = f.request("a"), away = f.get().selectSession("a");
    awayRequest.resolve(detail("a")); await away;
    const backRequest = f.request("old"), back = f.get().selectSession("old");
    assert.deepEqual(f.get().messages, fresh, "warm reveal must not resurrect an old wake body");
    backRequest.resolve(detail("old", fresh)); await back;
    assert.deepEqual(f.get().messages, fresh);
  });
}

test("wake delivery orders successive messages, deduplicates by session, and survives quick navigation", async () => {
  const f = wakeDeliveryFixture();
  const first = wakeDelivery("a", "first"), second = wakeDelivery("a", "second");
  const pendingA = f.request("a"), selectA = f.get().selectSession("a");
  f.receive(first); f.receive(second); f.receive({ ...first, message: { ...first.message } });
  const pendingB = f.request("b"), selectB = f.get().selectSession("b");
  f.receive(wakeDelivery("b", "first"));
  pendingB.resolve(detail("b", [wakeDelivery("b", "first").message])); await selectB;
  pendingA.resolve(detail("a", [])); await selectA;
  assert.equal(f.get().activeSessionId, "b");
  assert.deepEqual(ids(f.get().messages), [first.message.id]);
  assert.deepEqual(ids(f.runtime.sessionTranscriptCache.get("a")), [first.message.id, second.message.id]);
  assert.deepEqual(ids(f.get().retainedTranscripts.a), [first.message.id, second.message.id]);
  const backRequest = f.request("a"), back = f.get().selectSession("a");
  assert.deepEqual(ids(f.get().messages), [first.message.id, second.message.id]);
  backRequest.resolve(detail("a", [first.message, second.message])); await back;
  assert.deepEqual(ids(f.get().messages), [first.message.id, second.message.id]);
});

test("wake delivery shares canonical state with subsequent real background agent events", async () => {
  const f = wakeDeliveryFixture();
  const { createEventsSlice } = f.load(resolve(src, "stores/slices/events-slice.ts"));
  Object.assign(f.get(), createEventsSlice({ get: f.get, set: f.set, runtime: f.runtime,
    withoutRecordKey: (record, key) => Object.fromEntries(Object.entries(record).filter(([id]) => id !== key)),
    flushPendingSessionConfiguration: async () => {}, triggerAutoTitleSummarization: async () => {},
  }), { refreshQueuedPrompts: async () => {}, latestTurnResults: {} });
  const awayRequest = f.request("a"), away = f.get().selectSession("a");
  awayRequest.resolve(detail("a")); await away;
  const delivery = wakeDelivery();
  f.receive(delivery);
  const answer = { ...message("background-answer"), role: "assistant", status: "complete" };
  f.get().handleAgentEvent({ sessionId: "old", turnId: "background-turn", ts: 1, event: { type: "message_start", message: { ...answer, status: "streaming", content: "Working" } } });
  f.get().handleAgentEvent({ sessionId: "old", turnId: "background-turn", ts: 2, event: { type: "message_end", message: answer } });
  assert.deepEqual(ids(f.get().messages), ["a"], "background events never leak into the active session");
  assert.deepEqual(ids(f.runtime.sessionTranscriptCache.get("old")), ["old", delivery.message.id, answer.id]);
  const backRequest = f.request("old"), back = f.get().selectSession("old");
  assert.deepEqual(ids(f.get().messages), ["old", delivery.message.id, answer.id]);
  backRequest.resolve(detail("old", [message("old"), delivery.message, answer])); await back;
});

test("wake delivery keeps runtime eviction at twenty and retained panes at four", async () => {
  const f = wakeDeliveryFixture();
  for (let i = 0; i < 25; i++) f.receive(wakeDelivery(`unseen-${i}`, String(i)));
  assert.equal(f.runtime.sessionTranscriptCache.size, 20);
  assert.equal(f.runtime.sessionTranscriptCache.has("unseen-0"), false);
  assert.equal(f.runtime.sessionTranscriptCache.has("unseen-24"), true);
  assert.deepEqual(f.get().retainedSessionIds, ["old"]);
  assert.deepEqual(Object.keys(f.get().retainedTranscripts), ["old"]);
  assert.deepEqual(Object.keys(f.get().transcriptViews), []);
  f.set({ sessions: [...f.get().sessions, ...Array.from({ length: 6 }, (_, i) => summary(`pane-${i}`))] });
  f.api.getSession = async id => detail(id, [wakeDelivery(id, id).message]);
  for (let i = 0; i < 6; i++) {
    const id = `pane-${i}`;
    f.receive(wakeDelivery(id, id));
    await f.get().selectSession(id);
    assert.ok(f.get().retainedSessionIds.length <= 4);
    assert.ok(Object.keys(f.get().retainedTranscripts).length <= 4);
    assert.ok(f.runtime.sessionTranscriptCache.size <= 20);
  }
  assert.equal(f.get().retainedSessionIds.length, 4);
  assert.equal(f.get().retainedTranscripts["pane-0"], undefined);
});

test("wake delivery and held reads cannot revive a retired assistant identity", async () => {
  const f = wakeDeliveryFixture();
  const pending = f.request("a"), prefetch = f.runtime.loadSessionDetail("a", selectionReadOptions);
  f.runtime.forgetRetiredAssistant("a");
  f.receive(wakeDelivery("a"));
  pending.resolve(detail("a", [message("retired")])); await prefetch;
  assert.equal(f.runtime.sessionTranscriptCache.has("a"), false);
  assert.equal(f.get().retainedTranscripts.a, undefined);
  assert.deepEqual(ids(f.get().messages), ["old"]);
});

for (const recreateHandler of [false, true]) {
  test(`wake delivery replay after authoritative delete stays deleted (recreate handler=${recreateHandler})`, async () => {
    const f = wakeDeliveryFixture();
    const delivery = wakeDelivery();
    f.receive(delivery);
    const deletion = f.request("old"), deleting = f.get().selectSession("old");
    const durable = [message("owner-after-delete")];
    deletion.resolve(detail("old", durable)); await deleting;
    assert.deepEqual(f.get().messages, durable);
    const { createReminderDeliveryHandler } = f.load(resolve(src, "lib/assistant-reminder-delivery.ts"));
    const receive = recreateHandler ? createReminderDeliveryHandler({
      publish: incoming => f.get().receiveTranscriptDelivery(incoming),
      notify: () => assert.fail("idle replay must not alert"),
    }) : f.receive;
    receive({ ...delivery, message: { ...delivery.message }, recovered: true });
    assert.deepEqual(f.get().messages, durable, "a replayed receipt must not resurrect a durably deleted wake");
    assert.deepEqual(f.get().retainedTranscripts.old, durable);
    assert.deepEqual(f.runtime.sessionTranscriptCache.get("old"), durable);
    const pending = f.request("old"), refresh = f.get().selectSession("old");
    receive({ ...delivery, message: { ...delivery.message } });
    const newer = [message("new-authoritative-owner")];
    pending.resolve(detail("old", newer)); await refresh;
    assert.deepEqual(f.get().messages, newer, "old receipt replays must not fence a valid fresh read");
    assert.deepEqual(f.get().retainedTranscripts.old, newer);
    assert.deepEqual(f.runtime.sessionTranscriptCache.get("old"), newer);
    assert.deepEqual(f.reads, ["old", "old"]);
  });
}

test("wake delivery cold follow-up failure is observable, keeps the wake, and allows later recovery", async () => {
  const f = wakeDeliveryFixture();
  const stale = f.request("a"), opening = f.get().selectSession("a");
  const outcome = opening.then(() => ({ error: null }), error => ({ error }));
  const delivery = wakeDelivery("a");
  f.receive(delivery);
  const fresh = f.request("a");
  stale.resolve(detail("a", [message("stale")]));
  await flush();
  assert.deepEqual(f.reads, ["a", "a"], "cold selection must attempt the follow-up read");
  const failure = Error("authoritative follow-up unavailable");
  fresh.reject(failure);
  assert.equal((await outcome).error, failure, "selection exposes the replacement history error to its caller");
  assert.deepEqual(f.get().messages, [delivery.message]);
  assert.deepEqual(f.get().retainedTranscripts.a, [delivery.message]);
  assert.deepEqual(f.runtime.sessionTranscriptCache.get("a"), [delivery.message]);
  assert.equal(f.get().selectingSessionId, undefined);
  const retry = f.request("a"), recovering = f.get().selectSession("a");
  const durable = [message("existing-owner"), delivery.message];
  retry.resolve({ session: { ...summary("a"), messages: durable, messageStart: 20, hasMoreBefore: true } });
  await recovering;
  assert.deepEqual(f.get().messages, durable);
  assert.equal(f.get().sessionHistory.a.messageStart, 20);
  assert.equal(f.get().sessionHistory.a.hasMoreBefore, true);
});

test("wake delivery abandoned cold selection never starts a replacement or leaks after navigation", async () => {
  const f = wakeDeliveryFixture();
  const stale = f.request("a"), opening = f.get().selectSession("a");
  const delivery = wakeDelivery("a");
  f.receive(delivery);
  f.request("a");
  const destination = f.request("b"), away = f.get().selectSession("b");
  destination.resolve(detail("b")); await away;
  const start = f.snapshots.length;
  stale.resolve(detail("a", [message("stale")])); await opening;
  await flush();
  assert.deepEqual(f.reads, ["a", "b"], "cancelled navigation must not dispatch a replacement history read");
  assert.equal(f.get().activeSessionId, "b");
  assert.deepEqual(ids(f.get().messages), ["b"]);
  assert.deepEqual(f.runtime.sessionTranscriptCache.get("a"), [delivery.message]);
  assert.ok(f.snapshots.slice(start).every(state => state.activeSessionId === "b" && ids(state.messages).join() === "b"));
});

test("wake delivery identity retention is bounded while recent deletion replays stay suppressed", async () => {
  const f = wakeDeliveryFixture();
  const deliveries = Array.from({ length: 257 }, (_, index) => wakeDelivery("old", `receipt-${index}`));
  for (const delivery of deliveries) f.receive(delivery);
  const pending = f.request("old"), refresh = f.get().selectSession("old");
  pending.resolve(detail("old", [])); await refresh;
  f.receive(deliveries.at(-1));
  assert.deepEqual(f.get().messages, [], "recent replay must respect authoritative deletion");
  f.receive(deliveries[0]);
  assert.deepEqual(ids(f.get().messages), [deliveries[0].message.id], "identity retention must not grow beyond 256 receipts");
  assert.deepEqual(f.runtime.sessionTranscriptCache.get("old"), f.get().messages);
});

test("wake delivery cannot recreate a deleted session cache or retained pane", () => {
  const f = wakeDeliveryFixture();
  f.set({ sessionDeletionStates: { a: "deleted" } });
  f.receive(wakeDelivery("a"));
  assert.equal(f.runtime.sessionTranscriptCache.has("a"), false);
  assert.equal(f.get().retainedTranscripts.a, undefined);
  assert.deepEqual(ids(f.get().messages), ["old"]);
  assert.deepEqual(f.reads, []);
});

// Four physical pages of synthetic owner/assistant conversations. Body equality
// catches lost/replaced text as well as duplicate IDs and ordering regressions.
function pagedWakeFixture() {
  const f = wakeDeliveryFixture();
  const rows = Array.from({ length: 80 }, (_, index) => ({
    ...message(`history-${index}`), role: index % 2 ? "assistant" : "user",
    status: "complete", activeRevision: 1, content: `Historical body ${index}: 核对记录\n${"x".repeat(index + 1)}`,
  }));
  const requests = [], calls = [];
  f.api.getSession = (id, options) => {
    calls.push({ id, ...options });
    if (id !== "a") return Promise.resolve(detail(id));
    const pending = deferredPromise();
    requests.push({ ...pending, options });
    return pending.promise;
  };
  const page = (start, end = 80, tail = []) => ({ session: {
    ...summary("a"), messageCount: 80 + tail.length,
    messages: [...rows.slice(start, end), ...tail],
    messageStart: start, messageEnd: end + tail.length, hasMoreBefore: start > 0,
  } });
  const { transcriptViewMessages } = f.load(resolve(src, "lib/transcript-reading.ts"));
  const visible = (state = f.get()) => transcriptViewMessages(state.messages, state.transcriptViews.a);
  return { ...f, rows, requests, calls, page, visible };
}

for (const pageFirst of [false, true]) {
  test(`wake multipage history cold entry, background delivery and late reads (pageFirst=${pageFirst})`, async () => {
    const f = pagedWakeFixture();
    const first = wakeDelivery("a", "first"), second = wakeDelivery("a", "second");
    const opening = f.get().selectSession("a");
    f.receive(first);
    f.requests[0].resolve(f.page(60));
    await flush();
    assert.equal(f.requests.length, 2, "revoked cold entry reads fresh history without another selection");
    f.requests[1].resolve(f.page(60, 80, [first.message]));
    await opening;
    assert.deepEqual(f.visible(), [...f.rows.slice(60), first.message]);

    const paging = f.reading.loadTranscriptPage("a", "before");
    const older = f.requests.at(-1);
    await f.reading.loadTranscriptPage("a", "before");
    assert.equal(f.requests.length, 3, "repeated top-boundary events coalesce");
    await f.get().selectSession("b");
    const prefetch = f.runtime.loadSessionDetail("a", selectionReadOptions);
    const stale = f.requests.at(-1);
    const backgroundStart = f.snapshots.length;
    f.receive(second);
    f.receive(first);
    for (const state of f.snapshots.slice(backgroundStart)) {
      assert.equal(state.activeSessionId, "b");
      assert.deepEqual(ids(state.messages), ["b"], "background arrival never leaks into the foreground conversation");
    }
    const start = f.snapshots.length;
    const back = f.get().selectSession("a");
    const latest = f.requests.at(-1);
    assert.notEqual(latest, stale, "delivery detaches the pre-arrival latest read");
    stale.resolve(f.page(60));
    await flush();
    if (pageFirst) { older.resolve(f.page(40, 60)); await paging; }
    latest.resolve(f.page(60, 80, [first.message, second.message]));
    await Promise.all([back, prefetch]);
    if (!pageFirst) { older.resolve(f.page(40, 60)); await paging; }
    assert.deepEqual(f.visible(), [...f.rows.slice(40), first.message, second.message]);
    for (const state of f.snapshots.slice(start).filter(state => state.activeSessionId === "a")) {
      const visible = f.visible(state);
      assert.deepEqual(visible.slice(-22), [...f.rows.slice(60), first.message, second.message], "every warm frame retains complete bodies and both deliveries exactly once");
      assert.equal(new Set(ids(visible)).size, visible.length);
    }
    for (const [cursor, start] of [[40, 20], [20, 0]]) {
      const loading = f.reading.loadTranscriptPage("a", "before");
      const request = f.requests.at(-1);
      assert.equal(request.options.messageBefore, cursor);
      request.resolve(f.page(start, cursor));
      await loading;
    }
    assert.deepEqual(f.visible(), [...f.rows, first.message, second.message]);
    assert.equal(f.get().transcriptViews.a.messageStart, 0);
    assert.equal(f.get().transcriptViews.a.hasMoreBefore, false);
    const count = f.calls.length;
    await f.reading.loadTranscriptPage("a", "before");
    f.receive(second);
    assert.equal(f.calls.length, count, "end of history and duplicate delivery do not issue reads");
    assert.deepEqual(f.calls.filter(call => call.messageBefore !== undefined).map(call => call.messageBefore), [60, 40, 20]);
    assert.ok(f.calls.every(call => call.conversationLimit === 10 && call.historyByteBudget === undefined && call.historyRecordBudget === undefined));
    const canonical = [...f.rows.slice(60), first.message, second.message];
    assert.deepEqual(f.get().messages, canonical, "reading older pages never expands model input");
    assert.deepEqual(f.runtime.sessionTranscriptCache.get("a"), canonical);
    assert.deepEqual(f.get().retainedTranscripts.a, canonical);
    assert.equal(f.get().sessionHistory.a.messageStart, 60, "latest and reading cursors remain independent");
    assert.deepEqual(f.toasts, []);
  });
}

test("wake multipage history retries a failed older page without losing delivered or loaded bodies", async () => {
  const f = pagedWakeFixture();
  const opening = f.get().selectSession("a");
  f.requests.at(-1).resolve(f.page(60)); await opening;
  const firstPage = f.reading.loadTranscriptPage("a", "before");
  f.requests.at(-1).resolve(f.page(40, 60)); await firstPage;
  const failing = f.reading.loadTranscriptPage("a", "before");
  const failure = f.requests.at(-1);
  const delivery = wakeDelivery("a", "during-failure");
  f.receive(delivery);
  const canonical = f.get().messages;
  failure.reject(Error("Synthetic older-page failure")); await failing;
  assert.deepEqual(f.toasts, [{ text: "Synthetic older-page failure", variant: "error" }]);
  assert.deepEqual(f.visible(), [...f.rows.slice(40), delivery.message]);
  assert.equal(f.get().transcriptViews.a.loading, null);
  assert.equal(f.get().transcriptViews.a.pageRequest, undefined);
  assert.equal(f.get().transcriptViews.a.messageStart, 40);
  assert.equal(f.get().transcriptViews.a.hasMoreBefore, true);
  for (const [cursor, start] of [[40, 20], [20, 0]]) {
    const retry = f.reading.loadTranscriptPage("a", "before");
    assert.equal(f.requests.at(-1).options.messageBefore, cursor);
    f.requests.at(-1).resolve(f.page(start, cursor)); await retry;
  }
  assert.deepEqual(f.visible(), [...f.rows, delivery.message]);
  assert.equal(f.get().messages, canonical);
  assert.equal(f.runtime.sessionTranscriptCache.get("a"), canonical);
  assert.deepEqual(f.calls.filter(call => call.messageBefore !== undefined).map(call => call.messageBefore), [60, 40, 40, 20]);
});

for (const change of ["revision", "delete", "replacement"]) {
  test(`wake multipage history discards a held older page after authoritative ${change}`, async () => {
    const f = pagedWakeFixture();
    const delivery = wakeDelivery("a", "before-rewrite");
    const opening = f.get().selectSession("a");
    f.requests.at(-1).resolve(f.page(60)); await opening;
    f.receive(delivery);
    const firstPage = f.reading.loadTranscriptPage("a", "before");
    f.requests.at(-1).resolve(f.page(40, 60)); await firstPage;
    const paging = f.reading.loadTranscriptPage("a", "before");
    const stale = f.requests.at(-1);
    await f.get().selectSession("b");
    const back = f.get().selectSession("a");
    const fresh = change === "replacement" ? [message("replacement-owner"), message("replacement-answer")]
      : [...f.rows.slice(60), ...(change === "revision" ? [{ ...delivery.message, activeRevision: 2, content: "Authoritative edited body" }] : [])];
    f.requests.at(-1).resolve({ session: { ...summary("a"), messages: fresh, messageStart: 60, hasMoreBefore: true } });
    await back;
    assert.equal(f.get().transcriptViews.a, undefined, "rewrite releases the old reading range and request owner");
    stale.resolve(f.page(20, 40)); await paging;
    f.receive(delivery);
    assert.deepEqual(f.visible(), fresh, "late page and duplicate delivery cannot restore overwritten or deleted rows");
    assert.deepEqual(f.get().messages, fresh);
    assert.deepEqual(f.get().retainedTranscripts.a, fresh);
    assert.deepEqual(f.runtime.sessionTranscriptCache.get("a"), fresh);
    assert.equal(f.get().sessionHistory.a.messageStart, 60);
    assert.equal(f.get().sessionHistory.a.hasMoreBefore, true);
  });
}
