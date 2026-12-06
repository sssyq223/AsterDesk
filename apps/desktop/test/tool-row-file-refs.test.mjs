import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as shared from "@asterdesk/shared";

/*
 * The opener a tool row's summary and a tool result's file/match list call.
 *
 * Those surfaces route a file through `useOpenPreviewTarget`, which is expected
 * to reach the destination of the file it was given rather than one of its own
 * (ADR 0262). The contract is behavioral, so this exercises the real hook with
 * a recorded store and a stubbed `fs.resolveRef` reply: which work-panel entry
 * an actual click produces for each shape of resolution, and what happens when
 * nothing matches.
 */

const read = (relative) => readFileSync(new URL(relative, import.meta.url), "utf8");

/** Compile one desktop module and evaluate it against the given mocks. */
function loadModule(relative, imports) {
  const file = new URL(relative, import.meta.url);
  const { outputText } = ts.transpileModule(read(relative), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: file.pathname,
  });
  const module = { exports: {} };
  new Function("require", "exports", "module", outputText)(
    (id) => {
      assert.ok(Object.hasOwn(imports, id), `unmocked dependency: ${id}`);
      return imports[id];
    },
    module.exports,
    module,
  );
  return module.exports;
}

const calls = { tabs: [], files: [], urls: [], toasts: [], resolved: [], owners: [] };
let subscriptions = 0;
let pendingResolve = null;

/** The store the hook reads: mutable state plus recorded actions. */
const state = {
  workspace: { path: "C:/project" },
  sessions: [],
  activeSessionId: "session-1",
  pluginViews: [],
  openFileInWorkPanel: (...args) => calls.files.push(args),
  openUrlInWorkPanel: (...args) => calls.urls.push(args),
  openWorkPanelTab: (tab) => calls.tabs.push(tab),
  showToast: (...args) => calls.toasts.push(args),
};

/** What the next `fs.resolveRef` reply is; each case sets it. */
let nextMatch = null;
let resolveFails = false;

const workPanelTabs = loadModule("../src/lib/work-panel-tabs.ts", {});
const { useOpenPreviewTarget } = loadModule("../src/hooks/use-preview-target.ts", {
  react: React,
  "react-i18next": { useTranslation: () => ({ t: (key, values) => `${key}:${values?.name ?? ""}` }) },
  "../stores/app-store": { useAppStore: Object.assign((selector) => { subscriptions++; return selector(state); }, { getState: () => state }) },
  "../lib/api": {
    api: {
      fsResolveRef: async (ref, owner) => {
        calls.resolved.push(ref); calls.owners.push(owner);
        if (pendingResolve) return pendingResolve;
        if (resolveFails) throw new Error("host unavailable");
        return { match: nextMatch };
      },
    },
  },
  "../lib/chat-links": loadModule("../src/lib/chat-links.ts", { "@asterdesk/shared": shared }),
  "../lib/open-http-url": { openHttpUrl: (...args) => calls.urls.push(args) },
  "../lib/work-panel-tabs": workPanelTabs,
});

const flush = () => new Promise((resolve) => setImmediate(resolve));

function reset({ pluginView = false, browserView = false } = {}) {
  Object.values(calls).forEach((list) => list.splice(0, list.length));
  state.pluginViews = [];
  if (pluginView) state.pluginViews.push(workPanelTabs.FILE_MANAGER_PLUGIN_TAB);
  if (browserView) state.pluginViews.push(workPanelTabs.BROWSER_PLUGIN_TAB);
  nextMatch = null;
  resolveFails = false; subscriptions = 0; pendingResolve = null;
  state.activeSessionId = "session-1"; state.workspace = { path: "C:/project" };
  state.sessions = [{ id: "session-1", projectPath: "C:/project" }];
}

/**
 * Render a component that captures the opener, then click one target with it.
 * The hook is a real hook, so it has to run inside a render; the click happens
 * afterwards so no side effect fires while React is rendering.
 */
function captureOpener() {
  let open = null;
  function Harness() {
    open = useOpenPreviewTarget();
    return null;
  }
  renderToStaticMarkup(React.createElement(Harness));
  assert.equal(typeof open, "function", "the hook returned a click handler");
  return open;
}
async function click(target) { captureOpener()(target); await flush(); }

/** The match the main process would report for a project file. */
function projectMatch(overrides = {}) {
  return {
    root: "workspace",
    relativePath: "src/dir/a.ts",
    absolutePath: "C:/project/src/dir/a.ts",
    matchedBy: "exact-relative",
    projectRoot: { primary: true },
    ...overrides,
  };
}

test("a project file a tool surface names opens in the bundled file view", async () => {
  reset({ pluginView: true });
  nextMatch = projectMatch();
  await click({ kind: "file", path: "src/dir/a.ts" });
  // The reference is completed by the main process, not trusted as written.
  assert.deepEqual(calls.resolved, ["src/dir/a.ts"]);
  assert.deepEqual(calls.tabs, [
    {
      id: "plugin:pi.file-manager/manager",
      kind: "plugin",
      resource: "pi.file-manager/manager",
      location: "src/dir/a.ts",
    },
  ]);
  assert.deepEqual(calls.files, [], "the host file tab is not also opened");
  assert.deepEqual(calls.toasts, []);
});

test("without the file view a project file keeps falling back to the host file tab", async () => {
  reset();
  nextMatch = projectMatch();
  await click({ kind: "file", path: "src/dir/a.ts" });
  assert.deepEqual(calls.tabs, []);
  assert.equal(calls.files.length, 1);
  assert.equal(calls.files[0][0], "src/dir/a.ts");
});

function scratchMatch(relativePath) {
  return {
    root: "scratch",
    relativePath,
    absolutePath: `C:/data/scratch/session-1/${relativePath}`,
    matchedBy: "exact-relative",
  };
}

test("a non-HTML scratch file opens on the host file tab", async () => {
  reset({ pluginView: true });
  nextMatch = scratchMatch("notes.md");
  await click({ kind: "file", path: "notes.md" });
  assert.deepEqual(calls.tabs, [], "a file outside the project root is not the view's to show");
  assert.deepEqual(calls.urls, []);
  assert.deepEqual(calls.files, [["C:/data/scratch/session-1/notes.md", undefined]]);
});

test("a file from a sibling project folder opens in the view by absolute path", async () => {
  reset({ pluginView: true });
  nextMatch = projectMatch({
    relativePath: "lib/only-here.ts",
    absolutePath: "C:/project-second/lib/only-here.ts",
    projectRoot: { primary: false },
  });
  await click({ kind: "file", path: "lib/only-here.ts" });
  assert.equal(calls.tabs[0].location, "C:/project-second/lib/only-here.ts");
});

test("a primary-folder HTML page opens by its resolved absolute path", async () => {
  reset({ pluginView: true, browserView: true });
  nextMatch = projectMatch({ relativePath: "docs/page.html", absolutePath: "C:/project/docs/page.html" });
  await click({ kind: "file", path: "page.html" });
  assert.deepEqual(calls.tabs, [], "a page to run is not a file to read");
  assert.deepEqual(calls.files, []);
  assert.deepEqual(calls.urls, [["C:/project/docs/page.html"]]);
});

test("a primary-folder match overlapping scratch keeps its absolute preview target", async () => {
  reset({ browserView: true });
  state.workspace = { path: "C:/data" };
  state.sessions = [{ id: "session-1", projectPath: "C:/data" }];
  const match = scratchMatch("report.html");
  // The resolver checks the project first, even though this file is also in scratch.
  nextMatch = projectMatch({ relativePath: "scratch/session-1/report.html", absolutePath: match.absolutePath });
  await click({ kind: "file", path: "report.html" });
  assert.deepEqual(calls.urls, [[match.absolutePath]]);
  assert.deepEqual(calls.files, []);
  assert.deepEqual(calls.tabs, []);
});

test("a scratch HTML page opens in the side browser without a workspace", async () => {
  reset({ browserView: true });
  state.workspace = null;
  state.sessions = [{ id: "session-1" }];
  nextMatch = scratchMatch("report.html");
  await click({ kind: "file", path: "report.html" });
  assert.deepEqual(calls.resolved, ["report.html"]);
  assert.deepEqual(calls.owners, ["session-1"]);
  assert.deepEqual(calls.urls, [["C:/data/scratch/session-1/report.html"]]);
  assert.deepEqual(calls.files, []);
  assert.deepEqual(calls.tabs, []);
});

test("a sibling-folder HTML page opens in the side browser by absolute path", async () => {
  reset({ pluginView: true, browserView: true });
  nextMatch = projectMatch({
    relativePath: "docs/page.HTM",
    absolutePath: "C:/project-second/docs/page.HTM",
    projectRoot: { primary: false },
  });
  await click({ kind: "file", path: "docs/page.HTM" });
  assert.deepEqual(calls.urls, [["C:/project-second/docs/page.HTM"]]);
  assert.deepEqual(calls.files, []);
  assert.deepEqual(calls.tabs, []);
});

test("scratch HTML still opens as a host file with no workspace and Browser disabled", async () => {
  reset({ pluginView: true });
  state.workspace = null;
  state.sessions = [{ id: "session-1" }];
  nextMatch = scratchMatch("report.html");
  await click({ kind: "file", path: "report.html" });
  assert.deepEqual(calls.urls, []);
  assert.deepEqual(calls.files, [[nextMatch.absolutePath, undefined]]);
  assert.deepEqual(calls.tabs, []);
});

test("sibling HTML keeps the source viewer when Browser is disabled before resolution completes", async () => {
  reset({ pluginView: true, browserView: true });
  const match = projectMatch({
    relativePath: "docs/page.html",
    absolutePath: "C:/project-second/docs/page.html",
    projectRoot: { primary: false },
  });
  let resolve;
  pendingResolve = new Promise((res) => { resolve = res; });
  captureOpener()({ kind: "file", path: "page.html" });
  state.pluginViews = [workPanelTabs.FILE_MANAGER_PLUGIN_TAB];
  resolve({ match });
  await flush();
  assert.deepEqual(calls.urls, []);
  assert.deepEqual(calls.files, []);
  assert.deepEqual(calls.tabs, [workPanelTabs.fileManagerPluginTab(match.absolutePath)]);
});

for (const root of ["attachments", "external"]) {
  test(`an HTML file resolved from ${root} still opens on the host file tab`, async () => {
    reset({ pluginView: true, browserView: true });
    const absolutePath = `C:/data/${root}/upload.html`;
    nextMatch = { root, relativePath: "upload.html", absolutePath, matchedBy: "exact-absolute" };
    await click({ kind: "file", path: absolutePath });
    assert.deepEqual(calls.urls, []);
    assert.deepEqual(calls.files, [[absolutePath, undefined]]);
    assert.deepEqual(calls.tabs, []);
  });
}

test("a reference nothing answers reports itself and opens nothing", async () => {
  reset({ pluginView: true });
  nextMatch = null;
  await click({ kind: "file", path: "missing-helper.js" });
  assert.deepEqual(calls.tabs, []);
  assert.deepEqual(calls.files, []);
  assert.deepEqual(calls.urls, []);
  assert.equal(calls.toasts[0][0], "chat.fileRefMissing:missing-helper.js");
});

test("a failing resolve is reported instead of opening a panel", async () => {
  reset({ pluginView: true });
  resolveFails = true;
  await click({ kind: "file", path: "src/dir/a.ts" });
  assert.deepEqual(calls.tabs, []);
  assert.deepEqual(calls.files, []);
  assert.equal(calls.toasts[0][0], "chat.fileRefMissing:src/dir/a.ts");
});

test("a URL target keeps the embedded browser and never reaches file resolution", async () => {
  reset({ pluginView: true });
  await click({ kind: "url", url: "https://example.com/docs" });
  assert.deepEqual(calls.resolved, []);
  assert.deepEqual(calls.urls, [["https://example.com/docs"]]);
  assert.deepEqual(calls.tabs, []);
});


test("file openers do not subscribe every retained link to global navigation", async () => {
  reset(); const open = captureOpener();
  assert.equal(subscriptions, 0);
  state.activeSessionId = "session-2"; state.workspace = { path: "C:/second" };
  state.pluginViews = [{ pluginId: "pi.file-manager", viewId: "manager" }];
  nextMatch = projectMatch({relativePath:"next.ts"});
  open({kind:"file",path:"next.ts"}); await flush();
  assert.deepEqual(calls.owners,["session-2"]);assert.equal(calls.tabs[0].location,"next.ts");
});

test("late file resolutions cannot open a panel or toast in another session", async () => {
  for (const failure of [false, true]) {
    reset({ browserView: true });
    let resolve, reject;
    pendingResolve = new Promise((res, rej) => { resolve = res; reject = rej; });
    captureOpener()({ kind: "file", path: "old.html" });
    state.activeSessionId = "session-2";
    if (failure) reject(new Error("late failure"));
    else resolve({ match: scratchMatch("old.html") });
    await flush();
    assert.deepEqual(calls.owners, ["session-1"]);
    assert.deepEqual(calls.urls, []);
    assert.deepEqual(calls.tabs, []);
    assert.deepEqual(calls.files, []);
    assert.deepEqual(calls.toasts, []);
  }
});

for (const binding of ["session project", "active workspace"]) {
  test(`a late HTML resolution is ignored after the same session's ${binding} changes`, async () => {
    reset({ pluginView: true, browserView: true });
    let resolve;
    pendingResolve = new Promise((res) => { resolve = res; });
    captureOpener()({ kind: "file", path: "page.html" });
    if (binding === "session project") {
      state.sessions = [{ id: "session-1", projectPath: "C:/new-project" }];
    } else {
      state.workspace = { path: "C:/new-project" };
    }
    resolve({ match: projectMatch({ relativePath: "page.html", absolutePath: "C:/project/page.html" }) });
    await flush();
    assert.deepEqual(calls.owners, ["session-1"]);
    assert.deepEqual(calls.urls, []);
    assert.deepEqual(calls.tabs, []);
    assert.deepEqual(calls.files, []);
    assert.deepEqual(calls.toasts, []);
  });
}
