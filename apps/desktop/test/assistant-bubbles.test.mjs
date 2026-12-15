import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  splitAssistantChatBubbles,
  splitAssistantTurnBubbles,
  shouldShowAssistantWaitingBubble,
} = await import("../src/features/chat/transcript/assistant-bubbles.ts");

test("splitAssistantChatBubbles splits short conversational paragraphs into 2-4 bubbles", () => {
  const reply =
    "好的，明天早上 9 点提醒你交电费。\n\n顺便看了一下，上个月你是 5 号交的，要不要改成每月 5 号循环提醒？";
  assert.deepEqual(splitAssistantChatBubbles(reply), [
    "好的，明天早上 9 点提醒你交电费。",
    "顺便看了一下，上个月你是 5 号交的，要不要改成每月 5 号循环提醒？",
  ]);
});

test("splitAssistantChatBubbles keeps structured reports, lists, headings, tables, and code in one card", () => {
  const structuredSamples = [
    "单段简短回复不需要拆。",
    "概览如下：\n\n- 第一条\n- 第二条",
    "先看方案：\n\n1. 先建评测集\n2. 再改索引",
    "## 结论\n\n已经落地完成。",
    "**共性要求**\n\n需要工具调用和工作流编排。",
    "示例：\n\n```ts\nconst x = 1;\n```",
    "对比表：\n\n| A | B |\n| - | - |\n| 1 | 2 |",
    "一段话。\n\n二段话。\n\n三段话。\n\n四段话。\n\n五段话超过四段保持整卡。",
  ];
  for (const sample of structuredSamples) {
    assert.equal(
      splitAssistantChatBubbles(sample).length,
      1,
      `Should not split: ${sample}`,
    );
  }
});

test("splitAssistantTurnBubbles keeps total bubbles across multi-step ReAct replies at most 4", () => {
  // 1 pre-tool reply + 1 final reply with 3 short paragraphs -> 1 + 3 = 4 bubbles total
  const twoSteps = splitAssistantTurnBubbles([
    "我先帮你查一下记录。",
    "查到了。\n\n上次是 12 月 3 号聊的。\n\n需要我现在帮你记成提醒吗？",
  ]);
  assert.deepEqual(twoSteps.map((g) => g.length), [1, 3]);

  // 2 pre-tool replies + 1 final reply with 3 paragraphs -> final stays 1 bubble (total 3 <= 4)
  const threeSteps = splitAssistantTurnBubbles([
    "我先查一下记录。",
    "再核对一下时间。",
    "查到了。\n\n上次是 12 月 3 号聊的。\n\n需要我现在帮你记成提醒吗？",
  ]);
  assert.deepEqual(threeSteps.map((g) => g.length), [1, 1, 1]);
  assert.ok(threeSteps.flat().length <= 4);
});

test("splitAssistantTurnBubbles never splits streaming replies or colon-led structured summaries", () => {
  const partialSummary =
    "已查到，两条信息如下：\n\n**CUA 抢鼠标结论**（最后更新于 2026-12-04 08:43）：Slipwing 走 UIA 后台。";
  assert.deepEqual(
    splitAssistantTurnBubbles([
      { content: "好，我去查一下记忆和提醒清单。", streaming: false },
      { content: partialSummary, streaming: true },
    ]),
    [["好，我去查一下记忆和提醒清单。"], [partialSummary]],
  );
  // Even after streaming finishes, colon-led summaries and bold+paren headers stay one card.
  assert.equal(splitAssistantChatBubbles(partialSummary).length, 1);

  // Plain conversational text stays unsplit while streaming, then splits once settled.
  const conversational = "好的，记下了。\n\n到时候我提前叫你。";
  assert.deepEqual(
    splitAssistantTurnBubbles([{ content: conversational, streaming: true }]),
    [[conversational]],
  );
  assert.deepEqual(
    splitAssistantTurnBubbles([{ content: conversational, streaming: false }]),
    [["好的，记下了。", "到时候我提前叫你。"]],
  );
});

test("shouldShowAssistantWaitingBubble covers initial wait and mid-turn tool pauses without end flicker", () => {
  const msg = (role, content, status = "complete") => ({
    kind: "message",
    message: { id: "m", role, content, status, createdAt: "2026-12-16T00:00:00Z" },
  });
  const activity = { kind: "activity", items: [] };

  // Initial wait before any reply text
  assert.equal(shouldShowAssistantWaitingBubble([], { isActive: true, hasAnchor: false }), true);
  assert.equal(shouldShowAssistantWaitingBubble([activity], { isActive: true, hasAnchor: false }), true);

  // Bubble 1 streaming -> hide dots
  assert.equal(
    shouldShowAssistantWaitingBubble([msg("assistant", "好，我去查一下", "streaming")], {
      isActive: true,
      hasAnchor: true,
    }),
    false,
  );

  // Bubble 1 done + mid-turn tool / thinking / empty next frame -> show dots below bubble 1
  assert.equal(
    shouldShowAssistantWaitingBubble([msg("assistant", "好，我去查一下", "complete"), activity], {
      isActive: true,
      hasAnchor: true,
    }),
    true,
  );
  assert.equal(
    shouldShowAssistantWaitingBubble(
      [msg("assistant", "好，我去查一下", "complete"), activity, msg("assistant", "", "streaming")],
      { isActive: true, hasAnchor: true },
    ),
    true,
  );

  // Bubble 2 streaming -> hide dots
  assert.equal(
    shouldShowAssistantWaitingBubble(
      [msg("assistant", "好，我去查一下", "complete"), activity, msg("assistant", "已查到", "streaming")],
      { isActive: true, hasAnchor: true },
    ),
    false,
  );

  // Bubble 2 settled just before agent_end -> no brief flicker
  assert.equal(
    shouldShowAssistantWaitingBubble(
      [msg("assistant", "好，我去查一下", "complete"), activity, msg("assistant", "已查到，两条信息如下", "complete")],
      { isActive: true, hasAnchor: true },
    ),
    false,
  );

  // In-turn user steering -> show dots until assistant answers
  assert.equal(
    shouldShowAssistantWaitingBubble(
      [msg("assistant", "好，我去查一下", "complete"), msg("user", "顺便查下提醒", "complete")],
      { isActive: true, hasAnchor: true },
    ),
    true,
  );

  // Inactive turn -> never show dots
  assert.equal(shouldShowAssistantWaitingBubble([activity], { isActive: false, hasAnchor: true }), false);
});
