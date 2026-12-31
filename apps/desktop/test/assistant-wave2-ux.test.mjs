import assert from "node:assert/strict";
import { followUpActions } from "./helpers/reminder-follow-up-actions.mjs";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const quoteLib = await import("../src/lib/assistant-reply-quote.ts");
const dropLib = await import("../src/lib/assistant-drop-bridge.ts");
const reminderActionsLib = await import("../src/lib/assistant-reminder-actions.ts");

test("follow-up cards share the original occurrence and show controls only while active", t => {
  const { reminderOccurrenceId, matchesReminderDelivery } = reminderActionsLib;
  const source = { text: "Water", messageId: "assistant-reminder:rem-2", followUp: { sent: 1, skippedFirst: true } };
  const alias = (round, text = "Water", content = "Water\n\n原定时间：09:00") =>
    matchesReminderDelivery("assistant-followup:" + round + ":rem-2", text, content, source);
  assert.equal(alias(1), false);
  assert.equal(alias(2), true);
  assert.equal(alias(2, "Other"), false);
  assert.equal(alias(2, "Water", "Water"), false);
  source.followUp.skippedFirst = false;
  assert.equal(alias(1), true);
  assert.equal(alias(2), false);
  for (const round of [1, 2]) assert.equal(reminderOccurrenceId("assistant-followup:" + round + ":rem-2"), "assistant-reminder:rem-2");
  assert.equal(reminderOccurrenceId("assistant-followup:3:rem-2"), "assistant-followup:3:rem-2");
  let now = new Date(2026, 9, 30, 9).getTime();
  t.mock.method(Date, "now", () => now);
  const render = (followUp, checked = false, skipped = false) => renderToStaticMarkup(React.createElement(followUpActions.ReminderFollowUpActions, {
    className: "action", feedback: { entry: { checked, followUp, skipped }, checkInDisabled: false }, disabled: false,
  }));
  const active = { status: "active", nextAt: now + 30 * 60000, cutoffAt: now + 120 * 60000 };
  assert.match(render(), /reminderFollowUp.ask/);
  assert.match(render(active), /reminderFollowUp.defer/);
  assert.match(render(active), /reminderFollowUp.stop/);
  assert.doesNotMatch(render({ ...active, cutoffAt: now + 600000 }), /reminderFollowUp.defer/);
  for (const policy of [undefined, active, { ...active, status: "muted" }, { ...active, status: "finished" }, { ...active, cutoffAt: now - 1 }]) {
    assert.match(render(policy), /reminderFollowUp.skipOccurrence/);
  }
  assert.doesNotMatch(render({ ...active, status: "muted" }), /reminderFollowUp\.(defer|stop|ask)/);
  assert.doesNotMatch(render({ ...active, status: "finished" }), /reminderFollowUp\.(defer|stop|ask)/);
  assert.equal(render(active, true), "");
  for (const followUp of [undefined, active]) {
    const oldSnapshot = renderToStaticMarkup(React.createElement(followUpActions.ReminderFollowUpActions, {
      className: "action", feedback: { entry: { checked: false, followUp }, checkInDisabled: false }, disabled: false,
    }));
    assert.doesNotMatch(oldSnapshot, /reminderFollowUp.skipOccurrence/);
    assert.match(oldSnapshot, followUp ? /reminderFollowUp.defer/ : /reminderFollowUp.ask/);
  }
  assert.match(render(active, false, true), /role="status">reminderFollowUp.skippedOccurrence/);
  assert.doesNotMatch(render(active, false, true), /button/);
  now = new Date(2026, 9, 30, 23).getTime();
  assert.match(render(), /reminderFollowUp.late/);
  assert.match(render(), /reminderFollowUp.skipOccurrence/);
});
const require = createRequire(import.meta.url);

function installMockLocalStorage() {
  const map = new Map();
  globalThis.localStorage = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    clear: () => { map.clear(); },
  };
  return map;
}

test("reply-to quote store is session-isolated and formats excerpt + prompt cleanly", () => {
  quoteLib.resetAssistantReplyQuoteForTest();
  assert.equal(quoteLib.buildAssistantReplyExcerpt("> 老引用\n\n第一行\n第二行"), "老引用 第一行 第二行");
  assert.equal(quoteLib.buildAssistantReplyExcerpt("a".repeat(150), 20).length, 20);

  quoteLib.setAssistantReplyQuote({
    sessionId: "assistant-1",
    messageId: "m-1",
    role: "assistant",
    excerpt: "CUA 后台操作结论：只走后台不抢前台。",
    createdAt: new Date(2026, 11, 16, 1, 22).toISOString(),
  });

  assert.equal(quoteLib.getAssistantReplyQuote("other-session"), undefined);
  const stored = quoteLib.getAssistantReplyQuote("assistant-1");
  assert.ok(stored);
  const formatted = quoteLib.formatAssistantReplyQuotePrompt(
    stored,
    "那遇到弹窗怎么办？",
    new Date(2026, 11, 16, 12, 0).getTime(),
  );
  assert.equal(
    formatted,
    "> 引用（个人助手 · 今天 01:22）：CUA 后台操作结论：只走后台不抢前台。\n\n那遇到弹窗怎么办？",
  );

  quoteLib.clearAssistantReplyQuote("assistant-1");
  assert.equal(quoteLib.getAssistantReplyQuote("assistant-1"), undefined);
});

test("AssistantReplyQuoteBanner renders quoted speaker and excerpt for the active session", () => {
  quoteLib.resetAssistantReplyQuoteForTest();
  quoteLib.setAssistantReplyQuote({
    sessionId: "assistant-1",
    messageId: "m-9",
    role: "assistant",
    excerpt: "每周一、三、六晚上八点提醒你运动",
  });

  const source = readFileSync(new URL("../src/features/chat/composer/AssistantReplyQuoteBanner.tsx", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const exports = {};
  const modules = {
    react: React,
    "../../../lib/assistant-reply-quote": quoteLib,
    "./assistant-reply-quote.css": {},
  };
  runInNewContext(compiled, {
    exports,
    require: (id) => (id in modules ? modules[id] : require(id)),
  });

  const activeHtml = renderToStaticMarkup(
    React.createElement(exports.AssistantReplyQuoteBanner, { sessionId: "assistant-1" }),
  );
  assert.match(activeHtml, /回复 个人助手/);
  assert.match(activeHtml, /每周一、三、六晚上八点提醒你运动/);
  assert.match(activeHtml, /取消引用/);

  const otherHtml = renderToStaticMarkup(
    React.createElement(exports.AssistantReplyQuoteBanner, { sessionId: "other" }),
  );
  assert.equal(otherHtml, "");
});

test("conversation file drop bridge dispatches dropped files and ignores empty drops", () => {
  const received = [];
  const off = dropLib.subscribeAssistantDropItems((payload) => received.push(payload));
  dropLib.dispatchAssistantDropItems({ sessionId: "a", files: [], directories: [] });
  assert.equal(received.length, 0);

  dropLib.dispatchAssistantDropItems({
    sessionId: "a",
    files: [{ path: "D:/logs/error.log", name: "error.log", isDirectory: false }],
    directories: [],
  });
  off();
  assert.equal(received.length, 1);
  assert.equal(received[0].files[0].name, "error.log");
});

test("parseDeliveredReminderMessage and check-in ledger track recurring cumulative counts", () => {
  installMockLocalStorage();
  reminderActionsLib.resetReminderCheckInsForTest();

  assert.deepEqual(
    reminderActionsLib.parseDeliveredReminderMessage(
      "提醒：运动\n\n原定时间：2026/12/16 20:00:00（周期提醒已自动安排下一次）",
    ),
    { text: "运动", isRecurring: true },
  );
  assert.deepEqual(
    reminderActionsLib.parseDeliveredReminderMessage("提醒：喝口水\n\n原定时间：2026/12/16 12:00:00"),
    { text: "喝口水", isRecurring: false },
  );
  assert.equal(reminderActionsLib.parseDeliveredReminderMessage("进展汇报：项目已通过测试"), null);
  assert.equal(reminderActionsLib.parseDeliveredReminderMessage("好的，我帮你查一下。"), null);

  localStorage.setItem("asterdesk.assistant.reminderCheckins.v1", JSON.stringify({
    doneKeys: { "msg-day1": { text: "运动", checkedAt: 1 }, "msg-day2": { text: "运动", checkedAt: 2 } },
    countsByText: { "运动": 2 },
  }));
  reminderActionsLib.resetReminderCheckInsForTest();
  assert.deepEqual(reminderActionsLib.getReminderCheckInState("msg-day2", "运动"), { checked: true, count: 2 });
});

test("AssistantReminderBubbleActions renders snooze presets and cumulative check-in button on delivered reminders", () => {
  installMockLocalStorage();
  localStorage.setItem("asterdesk.assistant.reminderCheckins.v1", JSON.stringify({
    doneKeys: { "rem-2": { text: "运动", checkedAt: 2 } }, countsByText: { "运动": 2 },
  }));
  reminderActionsLib.resetReminderCheckInsForTest();

  const source = readFileSync(new URL("../src/features/chat/transcript/AssistantBubbleExtras.tsx", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const exports = {};
  const modules = {
    react: React,
    "../../../lib/api": { api: { forgetMemory: async () => ({ forgotten: true }), restoreMemory: async () => ({ memory: null }) } },
    "../../../lib/assistant-memory-tags": { extractTurnMemoryTags: () => [] },
    "../../../lib/memory-notification": { openMemoryViewer() {} },
    "../../../lib/assistant-reactions": {
      ASSISTANT_REACTION_EMOJIS: ["👍", "👌", "❤️"],
      extractAssistantQuickReplies: () => [],
      useAssistantReaction: () => [undefined, () => {}],
    },
    "../../../components/ReminderFollowUpActions": followUpActions,
    "../../../lib/assistant-reminder-actions": reminderActionsLib,
    "../../../stores/app-store": { useAppStore: { getState: () => ({ sendPrompt: async () => true }) } },
    "./assistant-bubble-extras.css": {},
  };
  runInNewContext(compiled, {
    exports,
    require: (id) => (id in modules ? modules[id] : require(id)),
  });

  const html = renderToStaticMarkup(
    React.createElement(exports.AssistantReminderBubbleActions, {
      messageId: "rem-2",
      content: "提醒：运动\n\n原定时间：2026/12/16 20:00:00（周期提醒已自动安排下一次）",
    }),
  );
  assert.match(html, /延后 10 分钟/);
  assert.match(html, /延后 1 小时/);
  assert.match(html, /已打卡 · 累计 2 次/);

  // Before the first authoritative read a modern delivery may already be
  // following up. Never offer a second ordinary reminder while loading.
  for (const messageId of ['assistant-reminder:rem-2', 'assistant-followup:1:rem-2', 'assistant-followup:3:rem-2']) {
    const pendingHtml = renderToStaticMarkup(React.createElement(exports.AssistantReminderBubbleActions, {
      messageId, content: "提醒：运动\n\n原定时间：2026/12/16 20:00:00",
    }));
    assert.doesNotMatch(pendingHtml, /延后 10 分钟/);
    assert.match(pendingHtml, /disabled/);
  }

  const nonReminderHtml = renderToStaticMarkup(
    React.createElement(exports.AssistantReminderBubbleActions, {
      messageId: "normal-1",
      content: "这是一条普通对话回复。",
    }),
  );
  assert.equal(nonReminderHtml, "");
});

test("top-right minimalist icon bar, drop overlay, lightbox gallery, and reply-quote submit are wired", () => {
  const bar = readFileSync(new URL("../src/components/AssistantTopRightBar.tsx", import.meta.url), "utf8");
  const transcript = readFileSync(new URL("../src/features/chat/transcript/ChatTranscript.tsx", import.meta.url), "utf8");
  const composer = readFileSync(new URL("../src/components/Composer.tsx", import.meta.url), "utf8");
  const submit = readFileSync(new URL("../src/features/chat/composer/hooks/useComposerSubmit.ts", import.meta.url), "utf8");
  const messageRow = readFileSync(new URL("../src/features/chat/transcript/MessageRow.tsx", import.meta.url), "utf8");

  assert.match(bar, /<AssistantReminderPopover[\s\S]*variant="icon"/);
  assert.match(bar, /<AssistantWorkOverview[\s\S]*variant="icon"/);
  assert.match(bar, /<AssistantPersonaDialog/);
  assert.match(transcript, /<AssistantTopRightBar/);
  assert.match(transcript, /assistant-chat-drop-overlay/);
  assert.match(transcript, /replyQuote:/);
  assert.match(composer, /<AssistantReplyQuoteBanner/);
  assert.match(composer, /subscribeAssistantDropItems/);
  assert.match(submit, /formatAssistantReplyQuotePrompt/);
  assert.match(messageRow, /galleryId=\{assistant \? "assistant-conversation"/);
});
