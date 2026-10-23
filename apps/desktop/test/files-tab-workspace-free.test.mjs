import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
const require = createRequire(import.meta.url);
const code = ts.transpileModule(readFileSync(new URL("../src/components/workpanel/FilesTab.tsx", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

function fixture(workspace = null) {
  const store = { workspace, workPanelFileRequest: null }, reads = [], lists = [];
  let index = 0, dirty = true, tree, fail = false;
  const cells = [], effects = [];
  const same = (a, b) => a && b && a.length === b.length && a.every((v, i) => v === b[i]);
  const react = {
    useState(value) { const i = index++; if (!(i in cells)) cells[i] = value; return [cells[i], (next) => { cells[i] = typeof next === "function" ? next(cells[i]) : next; dirty = true; }]; },
    useRef(value) { const i = index++; return cells[i] ??= { current: value }; },
    useMemo(fn, deps) { const i = index++; if (!same(cells[i]?.deps, deps)) cells[i] = { deps, value: fn() }; return cells[i].value; },
    useCallback(fn, deps) { return react.useMemo(() => fn, deps); },
    useEffect(fn, deps) { const i = index++; if (!same(cells[i]?.deps, deps)) { const previous = cells[i]; cells[i] = { deps }; effects.push(() => { previous?.cleanup?.(); cells[i].cleanup = fn(); }); } },
  };
  const exports = {};
  const deps = {
    react,
    "react/jsx-runtime": require("react/jsx-runtime"),
    "react-i18next": { useTranslation: () => ({ t: (key) => key }) },
    "../../stores/app-store": { useAppStore: (select) => select(store) },
    "../../lib/api": { api: {
      fsRead: async (path, mimeType) => { reads.push({ path, mimeType }); if (fail) throw Error("denied"); return { kind: "text", content: "scratch document", size: 16, truncated: false }; },
      fsList: async (path) => { lists.push(path); return []; },
    } },
    "../Markdown": { Markdown: "Markdown" },
    "../../lib/chat-links": { fileDirOf: (path) => path.replace(/[\\/][^\\/]+$/, "") },
    "../../lib/shiki": { resolveLang: () => null },
    "../ui": { TooltipButton: "TooltipButton", cx: (...values) => values.filter(Boolean).join(" ") },
    "../icons": { IconFolder: "IconFolder", IconFileText: "IconFileText", IconChevronRight: "IconChevronRight", IconChevronLeft: "IconChevronLeft", IconExternal: "IconExternal" },
    "./WorkTabEmpty": { WorkTabEmpty: "WorkTabEmpty" },
  };
  new Function("require", "exports", code)((name) => { assert.ok(name in deps, name); return deps[name]; }, exports);
  const render = () => { index = 0; dirty = false; tree = exports.FilesTab(); return tree; };
  const settle = async () => {
    for (let i = 0; i < 20; i++) {
      if (dirty) render();
      for (const fn of effects.splice(0)) fn();
      await new Promise((resolve) => setImmediate(resolve));
      if (!dirty && !effects.length) return tree;
    }
    throw Error("did not settle");
  };
  return { store, reads, lists, render, settle, fail: () => { fail = true; }, request(path, seq = 1, mimeType) { store.workPanelFileRequest = { path, seq, mimeType }; dirty = true; }, updateWorkspace(value) { store.workspace = value; dirty = true; }, get tree() { return tree; } };
}
function nodes(tree, predicate) {
  if (tree == null || typeof tree !== "object") return [];
  if (Array.isArray(tree)) return tree.flatMap((child) => nodes(child, predicate));
  return [...(predicate(tree) ? [tree] : []), ...nodes(tree.props?.children, predicate)];
}
const byClass = (tree, name) => nodes(tree, (n) => n.props?.className?.split(" ").includes(name));

test("workspace-free scratch link loads and displays the viewer instead of the project empty state", async () => {
  const f = fixture(); f.request("C:\\Users\\test\\.asterdesk\\scratch\\session\\report.md"); await f.settle();
  assert.equal(f.reads.length, 1); assert.equal(f.lists.length, 0);
  assert.equal(byClass(f.tree, "file-viewer").length, 1);
  assert.equal(nodes(f.tree, (n) => n.type === "Markdown")[0].props.source, "scratch document");
  const back = nodes(f.tree, (n) => n.props?.tooltip === "panel.files.back")[0]; back.props.onClick(); await f.settle();
  assert.equal(f.tree.type, "WorkTabEmpty"); assert.equal(f.tree.props.title, "panel.files.noWorkspace");
  assert.equal(f.reads.length, 1, "back must not replay the same request");
});

test("workspace-free attachment references preserve MIME metadata", async () => {
  const f = fixture(); f.request("attachments/abc123", 1, "text/plain"); await f.settle();
  assert.deepEqual(f.reads, [{ path: "attachments/abc123", mimeType: "text/plain" }]);
  assert.equal(byClass(f.tree, "file-viewer").length, 1); assert.deepEqual(f.lists, []);
});

test("POSIX and UNC resolved references also work without a workspace", async () => {
  for (const path of ["/home/test/.asterdesk/scratch/session/report.txt", "\\\\server\\share\\report.txt"]) {
    const f = fixture(); f.request(path); await f.settle(); assert.equal(f.reads[0].path, path); assert.equal(byClass(f.tree, "file-viewer").length, 1); assert.deepEqual(f.lists, []);
  }
});

test("relative project request waits for a workspace without consuming its sequence", async () => {
  const f = fixture(); f.request("src/report.txt"); await f.settle();
  assert.equal(f.reads.length, 0); assert.equal(f.tree.type, "WorkTabEmpty");
  f.updateWorkspace({ path: "C:/project" }); await f.settle();
  assert.equal(f.reads[0].path, "src/report.txt"); assert.ok(f.lists.includes("")); assert.ok(f.lists.includes("src"));
  assert.equal(byClass(f.tree, "file-viewer").length, 1);
});

test("backend rejection is shown as a read error, never hidden behind no-workspace", async () => {
  const f = fixture(); f.fail(); f.request("C:/outside/denied.txt"); await f.settle();
  assert.equal(f.reads.length, 1); assert.equal(byClass(f.tree, "file-viewer").length, 1);
  assert.ok(nodes(f.tree, (n) => n.type === "WorkTabEmpty" && n.props.title === "panel.files.error").length);
});

test("workspace-free idle view never lists a directory", async () => {
  const f = fixture(); await f.settle(); assert.deepEqual(f.lists, []); assert.deepEqual(f.reads, []); assert.equal(f.tree.type, "WorkTabEmpty");
});
