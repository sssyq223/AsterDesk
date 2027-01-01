import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const workLinks = await import("../src/lib/assistant-work-links.ts");
const overviewLib = await import("../src/lib/assistant-work-overview.ts");
const reminderFormat = await import("../src/lib/assistant-reminder-format.ts");
const zhCN = (await import("../../../packages/i18n/src/locales/zh-CN/index.ts")).default;
const require = createRequire(import.meta.url);

function dispatchMsg(messageId, sessionId, title, action = "spawn") {
  const receipt = { accepted: true, action, messageId, sessionId, status: "running" };
  return {
    role: "tool",
    toolName: "plugin_pi_session_orchestrator_SessionTask",
    toolArgs: { action, title },
    toolResult: { details: receipt, isError: false },
  };
}

test("buildAssistantWorkOverview deduplicates per receipt, prioritizes approvals then running, and preserves settled receipts", () => {
  const messages = [
    dispatchMsg("m-deleted", "w-deleted", "Old deleted session"),
    dispatchMsg("m-old-a", "w-a", "Duplicate"),
    dispatchMsg("m-old-a", "w-a", "Old task on A"),
    dispatchMsg("m-settled", "w-settled", "Completed check"),
    dispatchMsg("m-running", "w-run", "Active review"),
    dispatchMsg("m-new-a", "w-a", "Follow-up on A", "send"),
    dispatchMsg("m-perm", "w-perm", "Needs file read approval"),
  ];
  const sessions = [
    { id: "w-a", title: "Worker A", projectPath: "D:\\mold-agent\\MoldPilot", modelId: "deepseek-v4" },
    { id: "w-settled", title: "Worker S", projectPath: "D:/AsterDesk/", modelId: "gpt-5.6-sol" },
    { id: "w-run", title: "Worker R", projectPath: "", modelId: "claude-sonnet" },
    { id: "w-perm", title: "Worker P", projectPath: "D:\\AsterDesk", modelId: "gpt-5.6-sol" },
  ];
  const summaries = {
    "m-settled": { sessionId: "w-settled", status: "completed", result: { messageId: "m-settled", status: "completed" }, recentExchanges: [] },
    "m-new-a": { sessionId: "w-a", status: "completed", result: { messageId: "m-new-a", status: "completed", taskOutcome: { state: "paused" } }, recentExchanges: [] },
  };

  const result = overviewLib.buildAssistantWorkOverview({
    messages,
    sessions,
    runningSessions: { "w-run": true, "w-perm": true, "w-settled": true },
    pendingPermissions: { "w-perm": [{ id: "p1" }], "w-settled": [{ id: "stale" }] },
    summaries,
  });

  assert.equal(result.total, 5);
  assert.equal(result.waitingPermission, 1);
  assert.equal(result.running, 1);
  assert.equal(result.active, 2);
  assert.deepEqual(
    result.items.map((item) => [item.sessionId, item.messageId, item.state, item.projectLabel ?? null]),
    [
      ["w-perm", "m-perm", "waiting_permission", "AsterDesk"],
      ["w-run", "m-running", "running", null],
      ["w-a", "m-new-a", "paused", "MoldPilot"],
      ["w-settled", "m-settled", "returned", "AsterDesk"],
      ["w-a", "m-old-a", "unknown", "MoldPilot"],
    ],
  );
  // Settled durable receipts are never overridden by stale pending permission hints,
  // and deleted historical worker sessions are excluded by default.
  assert.equal(result.items[3].state, "returned");
  assert.equal(result.items.some((item) => item.sessionId === "w-deleted"), false);

  // Dismissed settled receipts are hidden, while active tasks always remain visible.
  const dismissed = overviewLib.buildAssistantWorkOverview({
    messages,
    sessions,
    runningSessions: { "w-run": true, "w-perm": true, "w-settled": true },
    pendingPermissions: { "w-perm": [{ id: "p1" }] },
    summaries,
    dismissedMessageIds: ["m-settled", "m-running"],
  });
  assert.equal(dismissed.total, 4);
  assert.equal(dismissed.items.some((item) => item.messageId === "m-settled"), false);
  assert.equal(dismissed.items.some((item) => item.messageId === "m-running"), true);
});

test("older dispatches are reachable in batches and cannot inherit a reused worker's controls", () => {
  const messages = Array.from({length: 13}, (_, i) => dispatchMsg(String(i), "worker", "Job " + i));
  const input = { messages, sessions: [{id: "worker"}], runningSessions: {worker: true}, pendingPermissions: {worker: [{}]} };
  const first = overviewLib.buildAssistantWorkOverview(input);
  assert.equal(first.items.length, 12);
  assert.equal(first.total, 13);
  assert.equal(first.active, 1);
  assert.equal(first.items[0].messageId, "12");
  assert.equal(first.items[0].state, "waiting_permission");
  const all = overviewLib.buildAssistantWorkOverview({...input, maxItems: 24});
  assert.equal(all.items.at(-1).messageId, "0");
  assert.equal(all.items.at(-1).isActive, false);
});

test("createAssistantFollowUpPrefill appends non-destructively to the assistant composer", () => {
  const prefill = overviewLib.createAssistantFollowUpPrefill("assistant-1", "针对「核查」补充要求：");
  assert.deepEqual(prefill, {
    sessionId: "assistant-1",
    text: "针对「核查」补充要求：",
    fileReferences: [],
    appendIfNonEmpty: true,
  });
});

test("formatWorkElapsed formats seconds, minutes, and hours compactly", () => {
  assert.equal(overviewLib.formatWorkElapsed(9_400), "9s");
  assert.equal(overviewLib.formatWorkElapsed(120_000), "2m");
  assert.equal(overviewLib.formatWorkElapsed(130_000), "2m 10s");
  assert.equal(overviewLib.formatWorkElapsed(3_900_000), "1h 5m");
});

test("AssistantWorkOverview renders compact live trigger and expanded popover with project/non-project labels and actions", async () => {
  const i18n = createInstance();
  await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { translation: zhCN } } });

  const source = readFileSync(new URL("../src/components/AssistantWorkOverview.tsx", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  let openState = false;
  let storeState = {
    activeSessionId: "assistant",
    messages: [],
    retainedTranscripts: {},
    sessions: [],
    runningSessions: {},
    pendingPermissions: {},
  };

  const exports = {};
  const modules = {
    react: {
      ...React,
      useState(initial) {
        const value = typeof initial === "function" ? initial() : initial;
        if (typeof value === "boolean") return [openState, () => {}];
        return [value, () => {}];
      },
      useEffect() {},
    },
    "react-i18next": { useTranslation: () => ({ t: i18n.t.bind(i18n) }) },
    "../lib/api": { api: { getSessionCollaboration: async () => ({}) } },
    "../lib/assistant-reminder-format": reminderFormat,
    "./use-assistant-popover": await import("../src/components/use-assistant-popover.ts"),
    "../lib/blocking-overlay": { useBlockingOverlay() {} },
    "../lib/assistant-work-links": workLinks,
    "../lib/assistant-work-overview": overviewLib,
    "../stores/app-store": { useAppStore: (selector) => selector(storeState) },
    "./assistant-work-overview.css": {},
  };

  runInNewContext(compiled, {
    exports,
    document: { visibilityState: "visible" },
    require: (id) => (id in modules ? modules[id] : require(id)),
  });

  // Empty transcript renders nothing.
  assert.equal(renderToStaticMarkup(React.createElement(exports.AssistantWorkOverview, { sessionId: "assistant" })), "");

  // Active + approval trigger pill.
  storeState = {
    ...storeState,
    messages: [
      dispatchMsg("m-perm", "w-perm", "检查 MoldPilot"),
      dispatchMsg("m-run", "w-run", "非项目脚本核查"),
    ],
    sessions: [
      { id: "w-perm", projectPath: "D:\\mold-agent\\MoldPilot", modelId: "deepseek-v4" },
      { id: "w-run", projectPath: "", modelId: "gpt-5.6-sol" },
    ],
    runningSessions: { "w-perm": true, "w-run": true },
    pendingPermissions: { "w-perm": [{ id: "p1" }] },
  };
  openState = false;
  const collapsed = renderToStaticMarkup(
    React.createElement(exports.AssistantWorkOverview, { sessionId: "assistant", onNavigate: () => {} }),
  );
  assert.match(collapsed, /待审批 1 · 进行中 1/);
  assert.doesNotMatch(collapsed, /编排总览/);

  // Expanded popover lists both project and non-project workers with Open / Stop / Follow-up actions,
  // plus clear/dismiss controls for settled records.
  storeState = {
    ...storeState,
    messages: [
      dispatchMsg("m-done", "w-done", "已完成核查"),
      dispatchMsg("m-perm", "w-perm", "检查 MoldPilot"),
      dispatchMsg("m-run", "w-run", "非项目脚本核查"),
    ],
    sessions: [
      { id: "w-done", projectPath: "D:\\AsterDesk", modelId: "deepseek-v4" },
      { id: "w-perm", projectPath: "D:\\mold-agent\\MoldPilot", modelId: "deepseek-v4" },
      { id: "w-run", projectPath: "", modelId: "gpt-5.6-sol" },
    ],
  };
  openState = true;
  const expanded = renderToStaticMarkup(
    React.createElement(exports.AssistantWorkOverview, { sessionId: "assistant", onNavigate: () => {} }),
  );
  assert.match(expanded, /编排总览/);
  assert.match(expanded, /清空已结束/);
  assert.doesNotMatch(expanded, /任务与汇报/);
  assert.match(expanded, /MoldPilot/);
  assert.match(expanded, /非项目/);
  assert.match(expanded, /等待授权/);
  assert.match(expanded, /打开/);
  assert.match(expanded, /停止/);
  assert.match(expanded, /补充/);
  assert.match(expanded, /从总览移除：已完成核查/);

  // Recurring projectless scheduled task displays recurrence label and daily non-project tag.
  const expandedRecurring = renderToStaticMarkup(
    React.createElement(exports.AssistantWorkOverview, {
      sessionId: "assistant",
      onNavigate: () => {},
      scheduledTasks: [
        {
          id: "rec-1",
          sourceSessionId: "assistant",
          title: "每周一三五行业晨报",
          objective: "整理行业新闻",
          acceptance: "3 条要点",
          state: "scheduled",
          phase: "work",
          attempt: 0,
          transportFailures: 0,
          createdAt: Date.parse("2026-12-17T08:00:00+08:00"),
          updatedAt: Date.parse("2026-12-17T08:00:00+08:00"),
          startAt: Date.parse("2026-12-18T09:00:00+08:00"),
          recurrence: { frequency: "weekly", weekdays: [1, 3, 5] },
          permissionCeiling: "accept-edits",
          events: [],
        },
      ],
    }),
  );
  assert.match(expandedRecurring, /已预约定时派工 \(1\)/);
  assert.match(expandedRecurring, /每周一、三、五/);
  assert.match(expandedRecurring, /日常（无项目）/);
});

test("clear-all returns every settled dispatch beyond maxItems and clearedBefore hides older settled history while keeping active and newer dispatches", () => {
  const older = { ...dispatchMsg("m-old-1", "w-old-1", "旧任务1"), createdAt: "2026-12-10T10:00:00Z" };
  const older2 = { ...dispatchMsg("m-old-2", "w-old-2", "旧任务2"), createdAt: "2026-12-11T10:00:00Z" };
  const older3 = { ...dispatchMsg("m-old-3", "w-old-3", "旧任务3"), createdAt: "2026-12-12T10:00:00Z" };
  const active = { ...dispatchMsg("m-active", "w-active", "进行中任务"), createdAt: "2026-12-12T09:00:00Z" };
  const newer = { ...dispatchMsg("m-new", "w-new", "清空后新任务"), createdAt: "2026-12-16T01:00:00Z" };
  const sessions = [
    { id: "w-old-1" },
    { id: "w-old-2" },
    { id: "w-old-3" },
    { id: "w-active" },
    { id: "w-new" },
  ];

  // Even when maxItems=2 caps rendered items, settledMessageIds includes all 3 settled dispatches.
  const capped = overviewLib.buildAssistantWorkOverview({
    messages: [older, older2, older3],
    sessions,
    maxItems: 2,
  });
  assert.equal(capped.items.length, 2);
  assert.deepEqual(capped.settledMessageIds, ["m-old-3", "m-old-2", "m-old-1"]);

  // clearedBefore suppresses all settled dispatches up to that timestamp, while active and newer dispatches stay visible.
  const cutoff = Date.parse("2026-12-15T23:59:59Z");
  const afterClear = overviewLib.buildAssistantWorkOverview({
    messages: [older, older2, older3, active, newer],
    sessions,
    runningSessions: { "w-active": true },
    clearedBefore: cutoff,
  });
  assert.deepEqual(
    afterClear.items.map((item) => item.messageId),
    ["m-active", "m-new"],
  );

  // Undated settled rows and naive SQLite UTC timestamps also honor clearedBefore and cannot resurrect.
  const undated = { ...dispatchMsg("m-undated", "w-undated", "无时间戳旧派工") };
  const sqliteUtc = { ...dispatchMsg("m-sqlite", "w-sqlite", "SQLite UTC旧派工"), createdAt: "2026-12-15 22:00:00" };
  const afterClearMixed = overviewLib.buildAssistantWorkOverview({
    messages: [undated, sqliteUtc, newer],
    sessions: [...sessions, { id: "w-undated" }, { id: "w-sqlite" }],
    clearedBefore: cutoff,
  });
  assert.deepEqual(
    afterClearMixed.items.map((item) => item.messageId),
    ["m-new"],
  );
});
