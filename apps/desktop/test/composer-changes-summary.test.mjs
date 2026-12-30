import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as review from "../src/lib/workspace-review.ts";
import * as fileKind from "../src/lib/file-kind.ts";
import * as tabs from "../src/lib/work-panel-tabs.ts";
import { en } from "../../../packages/i18n/src/locales/en/index.ts";

const require = createRequire(import.meta.url);
const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const source = read("../src/features/chat/composer/ComposerChangesSummary.tsx");
const code = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
} }).outputText;
const change = (extra = {}) => ({
  version: 1, snapshotId: "snap-1", messageId: "tool-1", path: "src/a.ts",
  operation: "edit", status: "modified", state: "active", additions: 4,
  deletions: 1, hunks: [], reversible: true, ...extra,
});
const message = (extra = {}, overrides = {}) => ({
  id: "tool-1", role: "tool", content: "", createdAt: "2026-01-01T00:00:00Z",
  toolName: "Edit", toolStatus: "success",
  toolResult: { details: { root: "workspace", review: change(extra) } }, ...overrides,
});
const summarize = (messages) => review.summarizeActiveReviewFiles(review.reviewChangesFromMessages(messages));

test("empty, invalid, failed, non-workspace and absent evidence contributes nothing", () => {
  const empty = { files: [], fileCount: 0, additions: 0, deletions: 0, hasTextChanges: false, countsIncomplete: false };
  assert.deepEqual(summarize([]), empty);
  assert.deepEqual(summarize([
    message({}, { toolStatus: "error" }), message({}, { toolName: "Read" }),
    message({}, { role: "assistant" }), message({ additions: -1 }),
    message({ deletions: 1.5 }), message({ snapshotId: "" }),
    message({}, { toolResult: { details: { root: "scratch", review: change() } } }),
    message({}, { toolResult: {} }),
  ]), empty);
});

test("snapshots deduplicate and repeated paths accumulate valid Write/Edit records", () => {
  const result = summarize([
    message(), message(),
    message({ snapshotId: "snap-2", additions: 3, deletions: 5 }, { toolName: "Write" }),
    message({ snapshotId: "snap-3", path: "b.ts", additions: 2, deletions: 0 }),
  ]);
  assert.equal(result.fileCount, 2);
  assert.equal(result.additions, 9);
  assert.equal(result.deletions, 6);
  assert.deepEqual(result.files[0], { path: "src/a.ts", additions: 7, deletions: 6, binary: false, truncated: false, hasTextChanges: true });
});

test("rolled back snapshots are excluded even when a stale duplicate follows", () => {
  for (const records of [
    [message(), message({ state: "rolledBack" })],
    [message({ state: "rolledBack" }), message()],
  ]) assert.equal(summarize(records).fileCount, 0);
  const result = summarize([message({ state: "rolledBack" }), message({ snapshotId: "s2" })]);
  assert.equal(result.fileCount, 1);
  assert.equal(result.additions, 4);
});

test("binary files count once with no invented lines; mixed paths retain only text counts", () => {
  const binary = message({ binary: true, path: "image.png", additions: 900, deletions: 800 });
  const result = summarize([binary, binary]);
  assert.equal(result.fileCount, 1);
  assert.equal(result.additions, 0);
  assert.equal(result.deletions, 0);
  assert.equal(result.hasTextChanges, false);
  assert.equal(result.files[0].binary, true);
  const mixed = summarize([binary, message({ snapshotId: "text", path: "image.png" })]);
  assert.equal(mixed.fileCount, 1);
  assert.equal(mixed.additions, 4);
  assert.equal(mixed.files[0].hasTextChanges, true);
});

test("same snapshot on different paths stays independent of rollback", () => {
  const result = summarize([message({ path: "a.ts", state: "rolledBack" }), message({ path: "b.ts" })]);
  assert.equal(result.fileCount, 1);
  assert.equal(result.files[0].path, "b.ts");
  assert.equal(result.additions, 4);
});

test("truncated records never contribute pretend exact line counts", () => {
  const result = summarize([message({ truncated: true, additions: 0, deletions: 0 }), message({ snapshotId: "text", additions: 3 })]);
  assert.equal(result.fileCount, 1);
  assert.equal(result.files[0].truncated, true);
  assert.equal(result.countsIncomplete, true);
  assert.equal(result.additions, 3);
  const onlyUnknown = summarize([message({ truncated: true, additions: 999 })]);
  assert.equal(onlyUnknown.additions, 0);
  assert.equal(onlyUnknown.hasTextChanges, false);
});

function fixture(extra = {}, realHooks = false) {
  let open = false;
  const calls = [];
  const state = {
    messages: [message()], isRunning: true, activeSessionId: "session-a", workspace: { path: "D:/fixture" },
    openWorkPanelTabForSession: (...args) => calls.push(args), ...extra,
  };
  const useAppStore = Object.assign((selector) => selector(state), { getState: () => state });
  const AnchoredMenu = ({ trigger, open, children }) => React.createElement(React.Fragment, null,
    trigger({ current: null }), open ? children : null);
  const exports = {};
  new Function("require", "exports", code)((id) => {
    if (id === "react") return realHooks ? React : {
      ...React, useMemo: (fn) => fn(), useCallback: (fn) => fn,
      useState: () => [open, (value) => { open = value; }],
      useId: () => "files-list",
    };
    if (id === "react-i18next") return { useTranslation: () => ({ t: (key, args) => {
      const text = en.chat.composerChanges[key.split(".").at(-1)];
      return text.replace("{{fileCount}}", String(args?.fileCount ?? "")).replace("{{count}}", String(args?.count ?? ""));
    } }) };
    if (id.endsWith("/app-store")) return { useAppStore };
    if (id.endsWith("/workspace-review")) return review;
    if (id.endsWith("/file-kind")) return fileKind;
    if (id.endsWith("/work-panel-tabs")) return tabs;
    // The compact rows open their file in the work panel; record the call so a
    // test can assert the row is wired without an Electron bridge.
    if (id.endsWith("/use-preview-target")) {
      return { useOpenChatFileRef: () => (path) => calls.push(["openFile", path]) };
    }
    return require(id);
  }, exports);
  const outer = (props) => exports.ComposerChangesSummary(props);
  const nodes = (props) => {
    const found = [];
    const walk = (node) => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!React.isValidElement(node)) return;
      found.push(node);
      if (typeof node.type === "function") walk(node.type(node.props));
      else walk(node.props.children);
    };
    walk(outer(props));
    return found;
  };
  return { state, calls, outer, Component: exports.ComposerChangesSummary, nodes,
    find: (name) => nodes().find((node) => node.props.className === name),
  };
}

const external = (id = "external-1", path = "D:/other/file.ts", stats, extra = {}) => message({}, {
  id, toolResult: { details: { root: "external", path, ...(stats ? { changeStats: stats } : {}) } }, ...extra,
});
const stats = (additions = 5, deletions = 2) => ({ version: 1, complete: true, additions, deletions });

test("external edits update real counts while legacy edits retain unknown counts", () => {
  const result = review.summarizeSessionFileChanges([external(), external(), external("second", "D:/other/new.ts", stats())]);
  assert.equal(result.fileCount, 2);
  assert.equal(result.additions, 5);
  assert.equal(result.deletions, 2);
  assert.equal(result.countsIncomplete, true);
  assert.equal(result.hasReview, false);
  assert.equal(result.files[0].hasTextChanges, false);
  assert.equal(result.files[0].root, "external");
});

test("bash results stay out of the structured edit summary", () => {
  const result = review.summarizeSessionFileChanges([
    external("bash", "D:/other/bulk.ts", stats(99, 12), { toolName: "Bash" }),
  ]);
  assert.equal(result.fileCount, 0);
  assert.equal(result.additions, 0);
  assert.equal(result.deletions, 0);
  assert.equal(result.countsIncomplete, false);
});

test("combined summary excludes scratch, failures and rollbacks, and never double-counts review plus stats", () => {
  const reviewed = message();
  reviewed.toolResult.details.path = "src/a.ts";
  reviewed.toolResult.details.changeStats = stats(99, 99);
  const result = review.summarizeSessionFileChanges([
    reviewed, reviewed, message({ snapshotId: "gone", state: "rolledBack", path: "gone.ts" }),
    external("failed", "bad.ts", stats(), { toolStatus: "error" }),
    external("scratch", "temp.ts", stats(), { toolResult: { details: { root: "scratch", path: "temp.ts", changeStats: stats() } } }),
    external("ok", "D:/other/file.ts", stats(2, 3)),
  ]);
  assert.equal(result.fileCount, 2);
  assert.equal(result.additions, 6);
  assert.equal(result.deletions, 4);
  assert.equal(result.hasReview, true);
  assert.equal(result.countsIncomplete, false);
});

test("unknown or invalid counts never invent a zero delta; Windows path aliases share one file", () => {
  const result = review.summarizeSessionFileChanges([
    external("first", "D:\\Other\\File.ts", stats()),
    external("second", "d:/other/file.ts", { ...stats(), additions: -1 }),
    external("binary", "D:/other/image.png", { version: 1, complete: false, binary: true }),
  ]);
  assert.equal(result.fileCount, 2);
  assert.equal(result.additions, 5);
  assert.equal(result.files[0].countsIncomplete, true);
  assert.equal(result.files[1].binary, true);
});

test("multi-path moves count source and destination but not scratch targets", () => {
  const moved = external("move", "D:/dest.ts");
  moved.toolResult.details.fileChanges = [
    { root: "external", path: "D:/source.ts", changeStats: stats(0, 4) },
    { root: "external", path: "D:/dest.ts", changeStats: stats(4, 0) },
    { root: "scratch", path: "temp.ts", changeStats: stats(9, 9) },
  ];
  const result = review.summarizeSessionFileChanges([moved, moved]);
  assert.equal(result.fileCount, 2);
  assert.equal(result.additions, 4);
  assert.equal(result.deletions, 4);
  assert.equal(result.hasReview, false);
});

test("SSR shows the running turn's first files, with real counts and truthful scope", () => {
  const f = fixture({}, true);
  const runningHtml = renderToStaticMarkup(React.createElement(f.Component));
  assert.match(runningHtml, /Files changed: 1/);
  assert.match(runningHtml, /\+4/);
  assert.match(runningHtml, /−1/);
  assert.match(runningHtml, /cumulative line counts, not a Git net diff/);
  assert.match(runningHtml, /Unloaded history is not included/);
  assert.match(runningHtml, /<ul/);
  assert.match(runningHtml, /src\/a.ts/);
  for (const extra of [{ messages: [] }, { messages: [message({ state: "rolledBack" })] },
    { manualCompactions: { "session-a": { requestId: 1 } } },
    { isRunning: false }, { activeSessionId: undefined }, { selectingSessionId: "session-b" }]) {
    const hidden = fixture(extra, true);
    assert.equal(renderToStaticMarkup(React.createElement(hidden.Component)), "");
  }
  const outside = fixture({ messages: [external()], workspace: null }, true);
  const html = renderToStaticMarkup(React.createElement(outside.Component));
  assert.match(html, /Files changed: 1/);
  assert.match(html, /Some line counts unavailable/);
  assert.doesNotMatch(html, /diff-count|composer-changes-review/);
});

test("an incomplete reconnect result keeps all known line counts visible", () => {
  const f = fixture({ messages: [
    external("known-a", "D:/other/a.ts", stats(12, 4)),
    external("unknown", "D:/other/b.ts"),
    external("known-b", "D:/other/c.ts", stats(7, 2)),
  ] }, true);
  const html = renderToStaticMarkup(React.createElement(f.Component));
  assert.match(html, /Files changed: 3/);
  assert.match(html, /\+19/);
  assert.match(html, /−6/);
  assert.match(html, /Some line counts unavailable/);
});

test("show more lists escaped paths, while review is only offered for workspace snapshots", () => {
  const path = `${"long/".repeat(30)}<file>.ts`;
  const f = fixture({ messages: [message({ path }), ...Array.from({ length: 4 }, (_, index) => external(String(index), `D:/file${index}.ts`, stats()))] });
  assert.equal(f.find("composer-changes-more").props["aria-expanded"], false);
  f.find("composer-changes-more").props.onClick();
  assert.equal(f.find("composer-changes-more").props["aria-expanded"], true);
  assert.equal(f.find("composer-changes-path").props.title, path);
  assert.match(renderToStaticMarkup(f.outer()), /&lt;file&gt;.ts/);
  f.find("composer-changes-review").props.onClick();
  assert.deepEqual(f.calls, [["session-a", { id: "review", kind: "review" }]]);
  const noReview = fixture({ messages: [external("outside", "D:/file.ts", stats())] });
  assert.equal(noReview.find("composer-changes-review"), undefined);
});

test("navigation guards stale Review callbacks and immutable tool completions update the card", () => {
  const f = fixture();
  const old = f.outer();
  f.state.messages = [...f.state.messages, external("new", "D:/new.ts", stats(10, 0))];
  assert.equal(f.outer().props.summary.additions, 14);
  f.state.activeSessionId = "session-b";
  assert.notEqual(f.outer().key, old.key);
  old.props.onReview();
  assert.deepEqual(f.calls, []);
  const next = f.outer();
  f.state.selectingSessionId = "session-c";
  assert.equal(f.outer(), null);
  next.props.onReview();
  assert.deepEqual(f.calls, []);
  f.state.selectingSessionId = undefined;
  f.state.workspace = { path: "D:/other" };
  next.props.onReview();
  assert.deepEqual(f.calls, []);
});

test("composer mounts the compact session changes card above the task status", () => {
  const composer = read("../src/components/Composer.tsx");
  const changesIndex = composer.indexOf("<ComposerChangesSummary compact />");
  const taskIndex = composer.indexOf("<PlanTaskStatusBar />");
  assert.notEqual(changesIndex, -1);
  assert.notEqual(taskIndex, -1);
  assert.ok(changesIndex < taskIndex, "file changes should render above the task status");
  assert.doesNotMatch(source, /AnchoredMenu/);
  assert.match(source, /isRunning/);
});

test("the file list is one grid with pinned columns, so every row lines its cells up", () => {
  const css = read("../src/styles/composer.css");
  const list = css.match(/\.composer-changes-files\s*\{([^}]*)\}/)[1];
  assert.match(list, /display: grid/);
  assert.match(list, /grid-template-columns: minmax\(0, 1fr\) max-content max-content max-content/);
  // The rows dissolve into that grid instead of owning a flex row of their own.
  assert.match(css, /\.composer-changes-file\s*\{\s*display: contents;?\s*\}/);
  assert.match(css, /\.composer-changes-file > \.diff-counts\s*\{\s*display: contents;?\s*\}/);
  // A cell with no column of its own would continue in whatever column the
  // previous row stopped at, so all four are pinned.
  assert.match(css, /\.composer-changes-path\s*\{[^}]*grid-column: 1/);
  assert.match(css, /\.composer-changes-scope\s*\{[^}]*grid-column: 2/);
  // Pinning alone is not enough: a cell left-aligned inside its track starts
  // every row's digits on one x, so `+1` and `+120` end at different points and
  // the numbers look ragged against the card's right side. Right-aligning the
  // cells makes the digits *end* on one x instead.
  for (const [selector, column] of [[".diff-count-add", 3], [".diff-count-del", 4]]) {
    const at = css.indexOf(`${selector} {`);
    assert.ok(at >= 0, `${selector} has a rule of its own`);
    const rule = css.slice(at, css.indexOf("}", at));
    assert.match(rule, new RegExp(`grid-column: ${column};`), `${selector} pins its column`);
    assert.match(rule, /text-align: right;/, `${selector} must right-align its digits`);
  }
});

test("a compact row opens its file in the work panel", () => {
  const result = fixture();
  const rows = result.nodes({ compact: true })
    .filter((node) => node.props.className === "composer-changes-file");
  assert.ok(rows.length > 0, "the compact popover lists its files");
  // A row is a control, not a label: reachable from the keyboard and announcing
  // the file it opens. The popover is only `role="group"` because of this.
  for (const row of rows) {
    assert.equal(row.props.role, "button");
    assert.equal(row.props.tabIndex, 0);
    assert.equal(row.props["aria-label"], row.props.title);
  }
  const [first] = rows;
  first.props.onClick();
  assert.deepEqual(result.calls.at(-1), ["openFile", first.props.title]);
  // Space and Enter activate it like a button; every other key must not.
  result.calls.length = 0;
  first.props.onKeyDown({ key: "Enter", preventDefault() {} });
  first.props.onKeyDown({ key: " ", preventDefault() {} });
  assert.equal(result.calls.length, 2);
  first.props.onKeyDown({ key: "Tab", preventDefault() {} });
  assert.equal(result.calls.length, 2, "only Enter and Space open a file");
});

test("compact file totals share the label typography and baseline", () => {
  const css = read("../src/styles/composer.css");
  assert.match(css, /\.composer-changes-summary\.is-compact \.composer-changes-heading\s*\{[^}]*align-items: baseline;/);
  assert.match(css, /\.composer-changes-summary\.is-compact \.composer-changes-totals\s*\{[^}]*align-items: baseline;[^}]*font: inherit;/);
  assert.match(css, /\.composer-changes-summary\.is-compact \.diff-counts,\s*\.composer-changes-summary\.is-compact \.diff-counts > span\s*\{[^}]*font: inherit;/);
});

test("the compact card shows only text and counts, with no frame of its own", () => {
  const css = read("../src/styles/composer.css");
  const at = css.indexOf(".composer-changes-summary.is-compact {");
  assert.ok(at >= 0, "the compact card has a rule of its own");
  const rule = css.slice(at, css.indexOf("}", at));
  // It sits directly on the composer background in both themes, so a fill, a
  // border or a radius would draw a box the user did not ask for.
  assert.match(rule, /border:\s*0/, "no border");
  assert.match(rule, /border-radius:\s*0/, "no radius");
  assert.match(rule, /background:\s*transparent/, "no fill");
  // The label and the counts must stay the only visible content.
  const label = css.match(/\.composer-changes-summary\.is-compact \.composer-changes-label\s*\{([^}]*)\}/);
  assert.ok(label, "the compact label keeps its own rule");
  // Body ink, not the graphite-blue `--ds-text-secondary`: the transcript card
  // above states the same sentence in body ink, so the two surfaces have to match.
  assert.match(label[1], /color:\s*var\(--ds-text-primary\)/);
});

test("a row never ends in a stray marker, and both scope labels share one cell", () => {
  const rows = (f) => renderToStaticMarkup(f.outer()).match(/<ul[\s\S]*?<\/ul>/)[0];
  // Legacy external edits have unknown counts; the row used to close with `—`.
  const legacy = fixture({ messages: [external(), external("second", "D:/other/new.ts", stats())] });
  assert.match(rows(legacy), /composer-changes-scope/);
  assert.doesNotMatch(rows(legacy), /composer-changes-incomplete|—/);
  // External *and* binary: both labels stay in the one scope cell, so the diff
  // counts keep their column.
  const both = fixture({ messages: [external("b", "D:/other/image.png", { version: 1, complete: false, binary: true })] });
  assert.equal(React.Children.count(both.find("composer-changes-scope").props.children), 2);
  assert.doesNotMatch(rows(both), /composer-changes-incomplete|—/);
});

test("exact tool statistics recover counts from truncated review previews without reviving rollbacks", () => {
  const item = message({ truncated: true, additions: 0, deletions: 0 });
  item.toolResult.details.changeStats = stats(8, 2);
  const summary = review.summarizeSessionFileChanges([item, item]);
  assert.equal(summary.fileCount, 1);
  assert.equal(summary.additions, 8);
  assert.equal(summary.deletions, 2);
  assert.equal(summary.countsIncomplete, false);
  assert.equal(summary.hasReview, true);
  assert.deepEqual(review.changeLineCountsFromMessage(item), { additions: 8, deletions: 2 });
  const rolledBack = structuredClone(item);
  rolledBack.toolResult.details.review.state = "rolledBack";
  assert.equal(review.summarizeSessionFileChanges([rolledBack, item]).fileCount, 0);
});


test("destination cached summary is present before revalidation completes, with no late insertion", () => {
  const f = fixture({ selectingSessionId: "session-b" }, true);
  const render = () => renderToStaticMarkup(React.createElement(f.Component, { compact: true }));
  assert.equal(render(), "", "outgoing session must not show the target's summary");
  Object.assign(f.state, { activeSessionId: "session-b", messages: [message()], isRunning: true });
  const firstPaint = render();
  assert.match(firstPaint, /composer-changes-summary is-compact/);
  assert.match(firstPaint, /Files changed: 1/);
  f.state.selectingSessionId = undefined;
  assert.equal(render(), firstPaint, "completing revalidation must not insert a new dock row");
  Object.assign(f.state, { activeSessionId: "session-c", selectingSessionId: "session-c", messages: [] });
  assert.equal(render(), "", "cold session cannot borrow previous session evidence");
});

test("showing the target cached summary does not bypass review navigation safety", () => {
  const f = fixture({ selectingSessionId: "session-a" });
  assert.ok(f.outer());
  f.find("composer-changes-review").props.onClick();
  assert.equal(f.calls.length, 0);
});

test("paged file-result metadata produces exactly the live change summary", () => {
  const stats = { version: 1, additions: 47, deletions: 2, complete: true };
  for (const state of ["active", "rolledBack"]) {
    for (const binary of [false, true]) {
      for (const multiPath of [false, true]) {
        const evidence = change({ state, binary, additions: 47, deletions: 2 });
        const details = {
          root: "workspace", path: "src/a.ts", changeStats: { ...stats, binary },
          review: evidence,
          ...(multiPath ? { fileChanges: [
            { root: "workspace", path: "old.ts", changeStats: stats },
            { root: "external", path: "new.ts", changeStats: stats },
          ] } : {}),
        };
        const live = message({}, { toolName: "PatchEdit", toolResult: {
          content: [{ type: "text", text: "large body".repeat(1000) }],
          details: { ...details, review: { ...evidence, hunks: [
            { header: "@@", lines: [{ type: "add", text: "large diff".repeat(1000) }] },
          ] } }, isError: false,
        } });
        const { hunks, ...metadata } = evidence;
        const paged = { ...live, displayTruncated: true, toolResult: {
          content: [{ type: "text", text: "[truncated for display]" }],
          details: { ...details, review: metadata }, isError: false,
        } };
        assert.deepEqual(review.summarizeSessionFileChanges([paged]),
          review.summarizeSessionFileChanges([live]));
      }
    }
  }
});
