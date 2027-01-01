import assert from "node:assert/strict";
import { followUpActions } from "./helpers/reminder-follow-up-actions.mjs";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import React from "react";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { renderToStaticMarkup } from "react-dom/server";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { zhCN } = await import("../../../packages/i18n/src/locales/zh-CN/index.ts");
await i18n.use(initReactI18next).use(createRequire(import.meta.url)("react-i18next").initReactI18next).init({ lng: "zh-CN", resources: { "zh-CN": { translation: zhCN } } });
const fmt = await import("../src/lib/assistant-reminder-format.ts");
const reminderActions = await import("../src/lib/assistant-reminder-actions.ts");
const seriesPolicies = await import("../src/lib/use-reminder-series-policies.ts");
const require = createRequire(import.meta.url);

test("formatReminderDueTime formats today, tomorrow, yesterday, same-year and other-year dates", () => {
  const now = new Date(2026, 11, 16, 10, 0).getTime();
  assert.equal(fmt.formatReminderDueTime(new Date(2026, 11, 16, 20, 0).getTime(), now), "今天 20:00");
  assert.equal(fmt.formatReminderDueTime(new Date(2026, 11, 17, 9, 30).getTime(), now), "明天 09:30");
  assert.equal(fmt.formatReminderDueTime(new Date(2026, 11, 15, 23, 10).getTime(), now), "昨天 23:10");
  assert.equal(fmt.formatReminderDueTime(new Date(2026, 10, 28, 23, 10).getTime(), now), "11月28日 23:10");
  assert.equal(fmt.formatReminderDueTime(new Date(2025, 10, 28, 23, 10).getTime(), now), "2025年11月28日 23:10");
});

test("groupRemindersForPopover buckets active and historical reminders cleanly and respects pending filter", () => {
  const now = new Date(2026, 11, 16, 10, 0).getTime();
  const rows = [
    { id: "past", text: "喝口水", dueAt: new Date(2026, 10, 28, 23, 10).getTime(), deliveredAt: new Date(2026, 10, 28, 23, 10).getTime(), createdAt: 1, state: "delivered", revision: 2 },
    { id: "today-active", text: "运动", dueAt: new Date(2026, 11, 16, 20, 0).getTime(), createdAt: 2, state: "scheduled", revision: 1, recurrence: { frequency: "weekly", weekdays: [1, 3, 6] } },
    { id: "tomorrow-active", text: "开会", dueAt: new Date(2026, 11, 17, 14, 0).getTime(), createdAt: 3, state: "scheduled", revision: 1 },
    { id: "yesterday-done", text: "买牛奶", dueAt: new Date(2026, 11, 15, 18, 0).getTime(), deliveredAt: new Date(2026, 11, 15, 18, 0).getTime(), createdAt: 4, state: "delivered", revision: 2 },
  ];

  const all = fmt.groupRemindersForPopover(rows, "all", now);
  assert.deepEqual(
    all.map((g) => [g.key, g.label, g.items.map((i) => i.id)]),
    [
      ["today", "今天", ["today-active"]],
      ["tomorrow", "明天", ["tomorrow-active"]],
      ["yesterday", "昨天", ["yesterday-done"]],
      ["earlier", "更早", ["past"]],
    ],
  );

  const pending = fmt.groupRemindersForPopover(rows, "pending", now);
  assert.deepEqual(
    pending.map((g) => [g.key, g.items.map((i) => i.id)]),
    [
      ["today", ["today-active"]],
      ["tomorrow", ["tomorrow-active"]],
    ],
  );
});

test("AssistantReminderPopover renders a dedicated reminders-only popover without task or report tabs", async () => {
  const source = readFileSync(new URL("../src/components/AssistantReminderPopover.tsx", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  let openState = false;
  let filterState = "all";
  let boolIndex = 0;
  const exports = {};
  const modules = {
    react: {
      ...React,
      useState(initial) {
        const value = typeof initial === "function" ? initial() : initial;
        if (typeof value === "boolean") {
          const idx = boolIndex++;
          return [idx === 0 ? openState : value, () => {}];
        }
        if (value === "all") return [filterState, () => {}];
        return [value, () => {}];
      },
      useEffect() {},
    },
    "../lib/api": { api: { assistantReminder: async () => ({}) } },
    "./use-assistant-popover": await import("../src/components/use-assistant-popover.ts"),
    "../lib/blocking-overlay": { useBlockingOverlay() {} },
    "./ReminderFollowUpActions": followUpActions,
    "../lib/assistant-reminder-actions": reminderActions,
    "../lib/use-reminder-series-policies": seriesPolicies,
    "../lib/assistant-reminder-format": fmt,
    "./assistant-reminder-popover.css": {},
  };

  const goals = {};
  const goalSource = readFileSync(new URL("../src/components/ReminderGoals.tsx", import.meta.url), "utf8");
  runInNewContext(ts.transpileModule(goalSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  }).outputText, { exports: goals, require: id => modules[id] ?? require(id) });
  modules["./ReminderGoals"] = goals;
  runInNewContext(compiled, {
    exports,
    crypto: globalThis.crypto,
    document: {},
    require: (id) => (id in modules ? modules[id] : require(id)),
  });

  const now = Date.now();
  const reminders = [
    { id: "r1", text: "运动", dueAt: now + 3_600_000, createdAt: 2, state: "scheduled", revision: 1, recurrence: { frequency: "weekly", weekdays: [1, 3, 6] } },
    { id: "r2", text: "喝口水", dueAt: now - 5 * 86_400_000, deliveredAt: now - 5 * 86_400_000, createdAt: 1, state: "delivered", revision: 2 },
  ];

  // Collapsed renders only the compact trigger pill.
  openState = false;
  boolIndex = 0;
  const collapsed = renderToStaticMarkup(
    React.createElement(exports.AssistantReminderPopover, { enabled: true, reminders, onChanged: async () => {} }),
  );
  assert.match(collapsed, /提醒 1/);
  assert.doesNotMatch(collapsed, /role="dialog"/);

  // Expanded renders reminders only (no task/report tabs or full management dialog).
  openState = true;
  filterState = "all";
  boolIndex = 0;
  const expanded = renderToStaticMarkup(
    React.createElement(exports.AssistantReminderPopover, { enabled: true, reminders, onChanged: async () => {} }),
  );
  assert.match(expanded, /role="dialog"/);
  assert.match(expanded, />提醒<\/h2>/);
  assert.match(expanded, /运动/);
  assert.match(expanded, /每周一、三、六/);
  assert.match(expanded, /喝口水/);
  assert.match(expanded, /编辑/);
  assert.match(expanded, /取消提醒/);
  assert.doesNotMatch(expanded, /任务与汇报/);
  assert.doesNotMatch(expanded, /role="tablist"/);

  // Pending filter hides delivered history.
  filterState = "pending";
  boolIndex = 0;
  const pendingOnly = renderToStaticMarkup(
    React.createElement(exports.AssistantReminderPopover, { enabled: true, reminders, onChanged: async () => {} }),
  );
  assert.match(pendingOnly, /运动/);
  assert.doesNotMatch(pendingOnly, /喝口水/);

  // Icon variant uses AlarmClock without a persistent numeric badge for scheduled reminders,
  // reserving a warning dot only for failed reminders.
  openState = false;
  boolIndex = 0;
  const iconClean = renderToStaticMarkup(
    React.createElement(exports.AssistantReminderPopover, {
      enabled: true,
      variant: "icon",
      alwaysShowTrigger: true,
      reminders,
      onChanged: async () => {},
    }),
  );
  assert.match(iconClean, /lucide-alarm-clock/);
  assert.doesNotMatch(iconClean, /assistant-topbar-icon-badge/);
  assert.doesNotMatch(iconClean, /assistant-topbar-icon-dot/);

  boolIndex = 0;
  const iconFailed = renderToStaticMarkup(
    React.createElement(exports.AssistantReminderPopover, {
      enabled: true,
      variant: "icon",
      alwaysShowTrigger: true,
      reminders: [{ ...reminders[0], state: "failed" }],
      onChanged: async () => {},
    }),
  );
  assert.match(iconFailed, /assistant-topbar-icon-dot is-warning/);
});
