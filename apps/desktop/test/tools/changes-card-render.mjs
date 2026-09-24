/*
  Renders the real file-changes cards to static HTML with a realistic mixed file
  list, so `verification/changes-card-columns.cjs` can measure the row columns in
  an offscreen Electron window.

  Run from apps/desktop:
    node test/tools/changes-card-render.mjs <outFile> [expanded|collapsed] [composer|transcript]

  `collapsed` (the default) renders the card as the user first sees it: three
  rows plus the "show more" button. `expanded` forces the list open so every row
  shape — workspace, external, binary, unknown counts — is present at once.
  `composer` (the default) is the card above the composer; `transcript` is the
  one that closes a finished assistant turn.
*/
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as review from "../../src/lib/workspace-review.ts";
import * as tabs from "../../src/lib/work-panel-tabs.ts";

const require = createRequire(import.meta.url);
const CARDS = {
  composer: {
    file: "../../src/features/chat/composer/ComposerChangesSummary.tsx",
    export: "ComposerChangesSummary",
  },
  transcript: {
    file: "../../src/features/chat/transcript/CompletedTurnChangesSummary.tsx",
    export: "CompletedTurnChangesSummary",
  },
};
const mode = process.argv[3] === "expanded" ? "expanded" : "collapsed";
const cardName = process.argv[4] === "transcript" ? "transcript" : "composer";
const card = CARDS[cardName];
const source = readFileSync(new URL(card.file, import.meta.url), "utf8");
const code = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
} }).outputText;

const stats = (additions, deletions) => ({ version: 1, complete: true, additions, deletions });
const change = (additions, deletions, extra = {}) => ({
  version: 1, snapshotId: `snap-${additions}-${deletions}`, messageId: "tool", path: "src/a.ts",
  operation: "edit", status: "modified", state: "active", additions, deletions, hunks: [],
  reversible: true, ...extra,
});
const workspace = (path, additions, deletions) => ({
  id: `ws-${path}`, role: "tool", content: "", createdAt: "2026-01-01T00:00:00Z",
  toolName: "Edit", toolStatus: "success",
  toolResult: { details: { root: "workspace", path, review: change(additions, deletions) } },
});
const external = (id, path, changeStats) => ({
  id, role: "tool", content: "", createdAt: "2026-01-01T00:00:00Z",
  toolName: "Edit", toolStatus: "success",
  toolResult: { details: { root: "external", path, ...(changeStats ? { changeStats } : {}) } },
});

/* The first three rows mirror the shape a real session produced: two external
 * edits whose counts came from a truncated preview (so their totals are flagged
 * incomplete) and one with exact counts. */
const messages = [
  external("e1", "D:\\asterdesk-v0.15.1-custom\\apps\\desktop\\package.json", stats(1, 1)),
  external("e2", "D:\\asterdesk-v0.15.1-custom\\apps\\desktop\\src\\styles\\composer.css", stats(28, 2)),
  external("e3", "D:\\asterdesk-v0.15.1-custom\\apps\\desktop\\src\\features\\chat\\transcript\\AssistantTurn.tsx", stats(22, 11)),
  workspace("src/lib/queue.ts", 120, 8),
  external("e5", "D:\\other\\logo.png", { version: 1, complete: false, binary: true }),
  external("e6", "D:/other/legacy.ts"),
];

const state = {
  messages, activeSessionId: "session-a", workspace: { path: "D:/fixture" },
  openWorkPanelTabForSession: () => {},
};
const useAppStore = Object.assign((selector) => selector(state), { getState: () => state });

const exports = {};
new Function("require", "exports", code)((id) => {
  if (id === "react") {
    return mode === "expanded" ? { ...React, useState: () => [true, () => {}] } : React;
  }
  if (id === "react-i18next") return { useTranslation: () => ({ t: (key, args) => {
    const zh = {
      files: "{{fileCount}} 个文件已更改", scope: "仅统计当前已加载会话的成功写入/编辑快照，不是整个项目的 Git 净差异",
      historyNote: "未加载的历史不计入", binary: "二进制", review: "审阅", incomplete: "部分行数未记录",
      external: "工作区外", showMore: "再显示 {{count}} 个文件", showLess: "收起",
    };
    return zh[key.split(".").at(-1)].replace("{{fileCount}}", String(args?.fileCount ?? "")).replace("{{count}}", String(args?.count ?? ""));
  } }) };
  if (id.endsWith("/app-store")) return { useAppStore };
  if (id.endsWith("/workspace-review")) return review;
  if (id.endsWith("/work-panel-tabs")) return tabs;
  return require(id);
}, exports);

/* The transcript card reads one finished assistant turn instead of the live
 * session, so the same file list is handed over as that turn's parts. */
const element = cardName === "transcript"
  ? React.createElement(exports.CompletedTurnChangesSummary, {
      entry: { kind: "assistant-turn", id: "turn-1", parts: messages.map((message) => ({ kind: "message", message })) },
      workspacePath: "D:/fixture",
      visible: true,
    })
  : React.createElement(exports.ComposerChangesSummary);
const html = renderToStaticMarkup(element);
const out = process.argv[2];
writeFileSync(out, html, "utf8");
console.log(`wrote ${out} (${cardName}, ${mode}, ${html.length} chars)`);
