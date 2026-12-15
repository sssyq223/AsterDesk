import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { splitAssistantChatBubbles } = await import(
  "../src/features/chat/transcript/assistant-bubbles.ts"
);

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
