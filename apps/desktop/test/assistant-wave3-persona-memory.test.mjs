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
const profileLib = await import("../src/lib/assistant-profile-card.ts");
const memoryTagsLib = await import("../src/lib/assistant-memory-tags.ts");
const require = createRequire(import.meta.url);

test("profile card codec round-trips structured fields and preserves legacy free-form persona text", () => {
  // Legacy plain persona text passes through losslessly.
  const legacy = profileLib.parseAssistantProfileCard("你叫小星，说话直接一点。");
  assert.equal(legacy.userAddress, "");
  assert.equal(legacy.replyStyle, "");
  assert.equal(legacy.customNotes, "你叫小星，说话直接一点。");
  assert.equal(profileLib.serializeAssistantProfileCard(legacy), "你叫小星，说话直接一点。");

  // Structured card + notes serialize cleanly and parse back identically.
  const card = {
    userAddress: "阿明",
    replyStyle: "direct",
    schedule: "工作日 9:30-23:30，晚上八点运动",
    toolRules: "CUA 只走后台不加 --allow-input",
    customNotes: "复杂方案讲清楚取舍。",
  };
  const serialized = profileLib.serializeAssistantProfileCard(card);
  assert.match(serialized, /\[用户画像与偏好\]/);
  assert.match(serialized, /称呼：阿明/);
  assert.match(serialized, /回复风格：简短直给/);
  assert.match(serialized, /作息时间：工作日 9:30-23:30，晚上八点运动/);
  assert.match(serialized, /常用工具规则：CUA 只走后台不加 --allow-input/);
  assert.match(serialized, /复杂方案讲清楚取舍。/);

  const reparsed = profileLib.parseAssistantProfileCard(serialized);
  assert.deepEqual(reparsed, card);
});

test("extractTurnMemoryTags extracts completed memory_save/memory_update writes and ignores errors or reads", () => {
  const parts = [
    {
      kind: "activity",
      items: [
        {
          kind: "tool",
          message: {
            id: "t-read",
            role: "tool",
            toolName: "memory_get",
            toolStatus: "success",
            toolArgs: { id: "m0" },
            createdAt: "2026-12-16T04:00:00Z",
          },
        },
        {
          kind: "tool",
          message: {
            id: "t-fail",
            role: "tool",
            toolName: "memory_save",
            toolStatus: "error",
            isError: true,
            toolArgs: { title: "失败的记忆" },
            createdAt: "2026-12-16T04:00:01Z",
          },
        },
        {
          kind: "tool",
          message: {
            id: "t-save",
            role: "tool",
            toolName: "memory_save",
            toolStatus: "success",
            toolArgs: { scope: "global", title: "CUA 不加 --allow-input" },
            toolResult: {
              details: {
                memory: {
                  id: "mem-101",
                  scope: "global",
                  title: "CUA 不加 --allow-input",
                },
              },
            },
            createdAt: "2026-12-16T04:00:02Z",
          },
        },
        {
          kind: "tool",
          message: {
            id: "t-pending",
            role: "tool",
            toolName: "memory_save",
            toolStatus: "success",
            toolArgs: { scope: "global", title: "喜欢晚间运动" },
            toolResult: {
              details: {
                status: "pending_confirmation",
                candidate: { id: "cand-9", scope: "global", title: "喜欢晚间运动" },
              },
            },
            createdAt: "2026-12-16T04:00:03Z",
          },
        },
      ],
    },
  ];

  const tags = memoryTagsLib.extractTurnMemoryTags(parts);
  assert.deepEqual(tags, [
    {
      key: "mem-101",
      id: "mem-101",
      candidateId: undefined,
      scope: "global",
      date: undefined,
      title: "CUA 不加 --allow-input",
      operation: "saved",
    },
    {
      key: "cand-9",
      id: undefined,
      candidateId: "cand-9",
      scope: "global",
      date: undefined,
      title: "喜欢晚间运动",
      operation: "pending",
    },
  ]);
});

test("AssistantMemorySavedTags renders subtle memory caption with view and undo controls", () => {
  const source = readFileSync(new URL("../src/features/chat/transcript/AssistantBubbleExtras.tsx", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const exports = {};
  const modules = {
    react: React,
    "../../../lib/api": { api: { forgetMemory: async () => ({ forgotten: true }), restoreMemory: async () => ({ memory: null }) } },
    "../../../lib/assistant-memory-tags": memoryTagsLib,
    "../../../lib/memory-notification": { openMemoryViewer() {} },
    "../../../lib/assistant-reactions": {
      ASSISTANT_REACTION_EMOJIS: ["👍", "👌", "❤️"],
      extractAssistantQuickReplies: () => [],
      useAssistantReaction: () => [undefined, () => {}],
    },
    "../../../components/ReminderFollowUpActions": followUpActions,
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

  const parts = [
    {
      kind: "activity",
      items: [
        {
          kind: "tool",
          message: {
            id: "t-save",
            role: "tool",
            toolName: "memory_save",
            toolStatus: "success",
            toolResult: { details: { memory: { id: "mem-1", scope: "global", title: "CUA 不加 --allow-input" } } },
            createdAt: "2026-12-16T04:00:02Z",
          },
        },
      ],
    },
  ];

  const html = renderToStaticMarkup(
    React.createElement(exports.AssistantMemorySavedTags, { sessionId: "assistant-1", parts }),
  );
  assert.match(html, /已记住：CUA 不加 --allow-input/);
  assert.match(html, /查看/);
  assert.match(html, /撤销/);
});

test("visual profile card and transparent memory tags are wired in persona dialog and turn view", () => {
  const persona = readFileSync(new URL("../src/components/AssistantPersonaDialog.tsx", import.meta.url), "utf8");
  const turn = readFileSync(new URL("../src/features/chat/transcript/AssistantTurn.tsx", import.meta.url), "utf8");
  const memoryManager = readFileSync(new URL("../src/components/UnifiedMemoryManager.tsx", import.meta.url), "utf8");

  assert.match(persona, /关于我 &amp; 助手性格/);
  assert.match(persona, /怎么称呼你/);
  assert.match(persona, /偏好的回复风格/);
  assert.match(persona, /作息时间/);
  assert.match(persona, /常用工具规则/);
  assert.match(turn, /<AssistantMemorySavedTags/);
  assert.match(memoryManager, /initialQuery/);
});
