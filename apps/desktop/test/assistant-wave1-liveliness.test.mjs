import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const moodLib = await import("../src/lib/assistant-mood.ts");
const reactionsLib = await import("../src/lib/assistant-reactions.ts");
const chimeLib = await import("../src/lib/assistant-chime.ts");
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

test("resolveAssistantMood prioritizes reminder > attention > tool > thinking > delegating > idle", () => {
  assert.deepEqual(moodLib.resolveAssistantMood({}), {
    mood: "idle",
    label: "在线待命",
    showLabel: false,
  });
  assert.deepEqual(moodLib.resolveAssistantMood({ hasActiveDelegation: true }), {
    mood: "delegating",
    label: "派工进行中",
    showLabel: true,
  });
  assert.deepEqual(moodLib.resolveAssistantMood({ isRunning: true, hasActiveDelegation: true }), {
    mood: "thinking",
    label: "思考中",
    showLabel: true,
  });
  assert.deepEqual(moodLib.resolveAssistantMood({ runProgressKey: "chat.toolBatchRunning", isRunning: true }), {
    mood: "tool",
    label: "查阅中",
    showLabel: true,
  });
  assert.deepEqual(moodLib.resolveAssistantMood({ waitingConfirmation: true, runProgressKey: "chat.toolBatchRunning" }), {
    mood: "attention",
    label: "等你确认",
    showLabel: true,
  });
  assert.deepEqual(moodLib.resolveAssistantMood({ reminderAlertActive: true, waitingConfirmation: true }), {
    mood: "reminder",
    label: "提醒到点",
    showLabel: true,
  });
});

test("AssistantStatusMood renders compact face when idle and labeled pill when active", () => {
  const source = readFileSync(new URL("../src/components/AssistantStatusMood.tsx", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const exports = {};
  const modules = {
    react: { ...React, useEffect() {} },
    "../lib/assistant-chime": chimeLib,
    "../lib/assistant-mood": moodLib,
    "./assistant-status-mood.css": {},
  };
  runInNewContext(compiled, {
    exports,
    require: (id) => (id in modules ? modules[id] : require(id)),
  });

  const idleHtml = renderToStaticMarkup(React.createElement(exports.AssistantStatusMood, {}));
  assert.match(idleHtml, /data-mood="idle"/);
  assert.match(idleHtml, /data-compact="true"/);
  assert.doesNotMatch(idleHtml, /assistant-status-mood-label/);

  const toolHtml = renderToStaticMarkup(
    React.createElement(exports.AssistantStatusMood, { runProgressKey: "chat.toolBatchRunning", isRunning: true }),
  );
  assert.match(toolHtml, /data-mood="tool"/);
  assert.match(toolHtml, /data-compact="false"/);
  assert.match(toolHtml, /查阅中/);
});

test("emoji reactions toggle, switch, clear, and persist in localStorage", () => {
  installMockLocalStorage();
  reactionsLib.resetAssistantReactionsCache();

  assert.equal(reactionsLib.getAssistantReaction("msg-1"), undefined);
  assert.equal(reactionsLib.toggleAssistantReaction("msg-1", "👍"), "👍");
  assert.equal(reactionsLib.getAssistantReaction("msg-1"), "👍");
  assert.equal(reactionsLib.toggleAssistantReaction("msg-1", "❤️"), "❤️");
  assert.equal(reactionsLib.getAssistantReaction("msg-1"), "❤️");
  assert.equal(reactionsLib.toggleAssistantReaction("msg-1", "❤️"), undefined);
  assert.equal(reactionsLib.getAssistantReaction("msg-1"), undefined);
});

test("extractAssistantQuickReplies suggests concise chips only for genuine confirmation prompts", () => {
  assert.deepEqual(
    reactionsLib.extractAssistantQuickReplies("要不要我现在帮你建个今晚八点的提醒？"),
    ["好，现在建", "先不用"],
  );
  assert.deepEqual(
    reactionsLib.extractAssistantQuickReplies("这个方案准备好了，需要我帮你现在派工执行吗？"),
    ["好，开始吧", "先不用"],
  );
  assert.deepEqual(
    reactionsLib.extractAssistantQuickReplies("这条结论要帮你记下来吗？"),
    ["好，记下来", "不用记"],
  );
  assert.deepEqual(
    reactionsLib.extractAssistantQuickReplies("要确认或删除，都跟我说一声。"),
    ["先保留着", "帮我取消"],
  );
  assert.deepEqual(
    reactionsLib.extractAssistantQuickReplies("要不要按这个方案继续？"),
    ["好，按这个办", "先不用"],
  );
  // Open-ended questions and normal statements stay chip-free.
  assert.deepEqual(reactionsLib.extractAssistantQuickReplies("你在哪个城市，有几年工作经验？"), []);
  assert.deepEqual(reactionsLib.extractAssistantQuickReplies("已经帮你在今晚八点设好了运动提醒。"), []);
  assert.deepEqual(reactionsLib.extractAssistantQuickReplies("把任务和交付要求发来就行。"), []);
});

test("AssistantBubbleExtras renders emoji reactions and quick-reply chips cleanly", () => {
  installMockLocalStorage();
  reactionsLib.resetAssistantReactionsCache();
  reactionsLib.toggleAssistantReaction("m-react", "👌");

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
    "../../../lib/assistant-reactions": reactionsLib,
    "../../../lib/assistant-reminder-actions": {
      parseDeliveredReminderMessage: () => null,
      SNOOZE_PRESETS: [],
      snoozeAssistantReminder: async () => ({ dueAtIso: "", timeLabel: "" }),
      useReminderCheckIn: () => ({ checked: false, count: 0, toggle: () => {} }),
    },
    "../../../stores/app-store": { useAppStore: { getState: () => ({ sendPrompt: async () => true }) } },
    "./assistant-bubble-extras.css": {},
  };
  runInNewContext(compiled, {
    exports,
    require: (id) => (id in modules ? modules[id] : require(id)),
  });

  const wrapHtml = renderToStaticMarkup(
    React.createElement(
      exports.AssistantReactionWrap,
      { messageId: "m-react" },
      React.createElement("div", { className: "assistant-chat-bubble" }, "已安排"),
    ),
  );
  assert.match(wrapHtml, /👍/);
  assert.match(wrapHtml, /👌/);
  assert.match(wrapHtml, /❤️/);
  assert.match(wrapHtml, /assistant-reaction-badge/);

  const chipsHtml = renderToStaticMarkup(
    React.createElement(exports.AssistantQuickReplyBar, {
      messageId: "m-confirm",
      content: "要不要我现在建个提醒？",
    }),
  );
  assert.match(chipsHtml, /好，现在建/);
  assert.match(chipsHtml, /先不用/);

  const emptyChipsHtml = renderToStaticMarkup(
    React.createElement(exports.AssistantQuickReplyBar, {
      messageId: "m-plain",
      content: "已经查完了。",
    }),
  );
  assert.equal(emptyChipsHtml, "");
});

test("shouldPlayAssistantChime respects preference, cooldown, focus, and reminder priority", () => {
  assert.equal(
    chimeLib.shouldPlayAssistantChime({
      enabled: false,
      kind: "reply",
      isViewingSession: false,
      windowFocused: false,
    }),
    false,
  );
  assert.equal(
    chimeLib.shouldPlayAssistantChime({
      enabled: true,
      kind: "reply",
      isViewingSession: true,
      windowFocused: true,
    }),
    false,
  );
  assert.equal(
    chimeLib.shouldPlayAssistantChime({
      enabled: true,
      kind: "reply",
      isViewingSession: false,
      windowFocused: true,
    }),
    true,
  );
  assert.equal(
    chimeLib.shouldPlayAssistantChime({
      enabled: true,
      kind: "approval",
      isViewingSession: true,
      windowFocused: false,
    }),
    true,
  );
  assert.equal(
    chimeLib.shouldPlayAssistantChime({
      enabled: true,
      kind: "reminder",
      isViewingSession: true,
      windowFocused: true,
    }),
    true,
  );
  assert.equal(
    chimeLib.shouldPlayAssistantChime({
      enabled: true,
      kind: "reply",
      isViewingSession: false,
      windowFocused: false,
      now: 10_000,
      lastPlayedAt: 9_200,
    }),
    false,
  );
  assert.equal(
    chimeLib.shouldPlayAssistantChime({
      enabled: true,
      kind: "reply",
      isViewingSession: false,
      windowFocused: false,
      now: 11_000,
      lastPlayedAt: 9_200,
    }),
    true,
  );
});

test("bubble entrance motion, stagger cadence, reduced-motion guard, and sound setting switch are wired", () => {
  const convCss = readFileSync(new URL("../src/features/chat/transcript/assistant-conversation.css", import.meta.url), "utf8");
  const turnTsx = readFileSync(new URL("../src/features/chat/transcript/AssistantTurn.tsx", import.meta.url), "utf8");
  const personaTsx = readFileSync(new URL("../src/components/AssistantPersonaDialog.tsx", import.meta.url), "utf8");

  assert.match(convCss, /@keyframes assistant-bubble-enter/);
  assert.match(convCss, /160ms/);
  assert.match(convCss, /translateY\(4px\)/);
  assert.match(convCss, /prefers-reduced-motion:\s*reduce/);
  assert.match(turnTsx, /--assistant-bubble-delay/);
  assert.match(turnTsx, /AssistantReactionWrap/);
  assert.match(turnTsx, /AssistantQuickReplyBar/);
  assert.match(personaTsx, /轻提示音/);
  assert.match(personaTsx, /试听/);
});
