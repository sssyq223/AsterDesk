import { describe, expect, it } from "vitest";
import { isAssistantPromiseOnlyTurn } from "./assistant-promise-recovery.js";

function assistantMsg(text: string, withTool = false) {
  return {
    role: "assistant",
    content: [
      { type: "text", text },
      ...(withTool ? [{ type: "toolCall", id: "tc-1", name: "memory_recall", arguments: {} }] : []),
    ],
  };
}

describe("isAssistantPromiseOnlyTurn", () => {
  it("catches short promise-to-check turns emitted without any tool call", () => {
    expect(isAssistantPromiseOnlyTurn(assistantMsg("先回你：好，我这就去查。"))).toBe(true);
    expect(isAssistantPromiseOnlyTurn(assistantMsg("好的，我这就去查一下。"))).toBe(true);
    expect(isAssistantPromiseOnlyTurn(assistantMsg("好，我去查。"))).toBe(true);
    expect(isAssistantPromiseOnlyTurn(assistantMsg("收到，我先确认一下。"))).toBe(true);
    expect(isAssistantPromiseOnlyTurn(assistantMsg("Got it, let me check right now."))).toBe(true);
  });

  it("never triggers when a tool call is already present", () => {
    expect(isAssistantPromiseOnlyTurn(assistantMsg("好，我这就去查。", true))).toBe(false);
  });

  it("never triggers on questions, normal statements, or full answers", () => {
    expect(isAssistantPromiseOnlyTurn(assistantMsg("要不要我现在帮你查一下？"))).toBe(false);
    expect(isAssistantPromiseOnlyTurn(assistantMsg("提醒已设好，今晚 20:00 提醒你运动。"))).toBe(false);
    expect(
      isAssistantPromiseOnlyTurn(
        assistantMsg("好，我去查了一下，CUA 后台操作结论如下：Slipwing 在计算器上验证通过，desktop.read 和 click 全走后台不抢前台，当前只有一条运动提醒在运行。"),
      ),
    ).toBe(false);
  });
});
