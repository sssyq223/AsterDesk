import { expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { repairToolCallHistory } from "./tool-call-history.js";

it.each([false, true])("preserves system deltas inside a tool batch (snapshot: %s)", snapshot => {
  const assistant: AgentMessage = { role: "assistant", content: [
    { type: "toolCall", id: "read-1", name: "Read", arguments: {} },
    { type: "toolCall", id: "read-2", name: "Read", arguments: {} },
  ], timestamp: 1, api: "openai-responses", provider: "fixture", model: "fixture", stopReason: "toolUse",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  const first: AgentMessage = { role: "system", content: "", sections: { progress: "running" }, timestamp: 2 };
  const second: AgentMessage = { role: "system", content: "", sections: { progress: "done" }, timestamp: 4 };
  const result: AgentMessage = { role: "toolResult", toolName: "Read", toolCallId: "read-1",
    content: [{ type: "text", text: "one" }], isError: false, timestamp: 3 };
  const last = { ...result, toolCallId: "read-2", timestamp: 5 };
  const messages = [assistant, first, ...(snapshot ? [structuredClone(assistant)] : []), result, second, last];
  expect(repairToolCallHistory(messages)).toEqual([assistant, first, result, second, last]);
  expect(messages).toHaveLength(snapshot ? 6 : 5);
});

it("keeps orphan rejection across a real user boundary with intervening system updates", () => {
  const system: AgentMessage = { role: "system", content: "update", timestamp: 1 };
  const user: AgentMessage = { role: "user", content: "New request", timestamp: 2 };
  const result: AgentMessage = { role: "toolResult", toolName: "Read", toolCallId: "orphan", content: [], isError: false, timestamp: 3 };
  expect(repairToolCallHistory([system, user, result])).toEqual([system, user]);
});
