import { expect, it } from "vitest";
import type { Agent } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Message } from "@earendil-works/pi-ai";
import type { UiMessage } from "@asterdesk/shared";
import { Type } from "typebox";
import { usageToPi } from "./agent-messages.js";
import { DesktopAgentRuntime } from "./runtime.js";

const name = "plugin_pi_session_orchestrator_SessionTask";
const report = "Review complete.\nCheck atomicity before the first write.";
const receipt = { messageId: "delivery", turnId: "review", status: "completed" };
const result = {
  action: "wait", timedOut: false,
  results: [{ ready: true, message: {
    id: receipt.messageId, turnId: receipt.turnId, targetSessionId: "worker",
    status: receipt.status, result: report,
  } }],
  workers: [{ sessionId: "worker", ...receipt, report, result: { ...receipt, text: report }, acceptanceStatus: "pending" }],
};

async function run(history: UiMessage[] = []) {
  const rows = new Map(history.map(row => [row.id, row]));
  const requests: Message[][] = [];
  const runtime = new DesktopAgentRuntime({
    sessionId: "leader", mode: "agent", thinkingLevel: "off", history,
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    provider: { id: "fixture", name: "Fixture", modelId: "fixture", apiStyle: "openai-chat",
      baseUrl: "https://fixture.invalid/v1", apiKey: "", authKind: "none", supportsReasoning: false, supportedThinkingLevels: ["off"] },
    pluginTools: [{ name, description: "Wait for review", parameters: Type.Object({ action: Type.String(), sessionId: Type.String() }) }],
    host: { call: async <T>(method: string) => (method === "tools.execute" ? { ok: true, content: structuredClone(result) } : undefined) as T },
    onEvent: ({ event }) => {
      if (event.type === "message_end") rows.set(event.message.id, structuredClone(event.message));
      if (event.type === "tool_start") rows.set(event.toolCallId, {
        id: event.toolCallId, role: "tool", content: "", createdAt: new Date().toISOString(),
        toolCallId: event.toolCallId, toolName: event.toolName, toolArgs: event.args,
      });
      if (event.type === "tool_end") {
        const row = rows.get(event.toolCallId);
        if (row) rows.set(row.id, { ...row, toolResult: event.result, toolStatus: event.isError ? "error" : "success" });
      }
    },
  });
  const agent = (runtime as unknown as { agent: Agent }).agent;
  agent.streamFunction = (model, context) => {
    requests.push(structuredClone(context.messages));
    const discover = !history.length && requests.length === 1;
    const wait = !history.length && requests.length === 2;
    const answer: AssistantMessage = {
      role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
      content: discover ? [{ type: "toolCall", id: "discover", name: "ToolSearch", arguments: { query: "SessionTask" } }]
        : wait ? [{ type: "toolCall", id: "review-wait", name, arguments: { action: "wait", sessionId: "worker" } }]
        : [{ type: "text", text: "Review received" }],
      usage: usageToPi(undefined), stopReason: discover || wait ? "toolUse" : "stop",
    };
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => stream.push({ type: "done", reason: discover || wait ? "toolUse" : "stop", message: answer }));
    return stream;
  };
  try {
    await runtime.prompt(history.length ? "Continue" : "Wait for the review", undefined, history.length ? "second" : "first");
    await runtime.waitForSettlement();
    const messages = requests.at(-1) ?? [];
    const replies = messages.filter(message => message.role === "toolResult" && message.toolCallId === "review-wait");
    expect(replies).toHaveLength(1);
    const reply = replies[0];
    expect(reply).toMatchObject({ toolName: name, isError: false });
    if (reply.role !== "toolResult") throw new Error("Missing wait tool result");
    const block = reply.content[0];
    if (block.type !== "text") throw new Error("Missing wait result text");
    return { text: block.text, rows: [...rows.values()] };
  } finally {
    await runtime.dispose();
  }
}

it("sends one review per completed wait on live and restored requests while preserving the full tool row", async () => {
  const live = await run();
  const saved = JSON.parse(JSON.stringify(live.rows)) as UiMessage[];
  expect(saved.find(row => row.toolCallId === "review-wait")?.toolResult).toMatchObject({
    content: [{ type: "text", text: JSON.stringify(result, null, 2) }], details: result,
  });
  const restored = await run(saved);
  expect(restored.text).toBe(live.text);
  expect(JSON.parse(live.text)).toEqual({
    ...result,
    workers: [{ sessionId: "worker", ...receipt, result: receipt, acceptanceStatus: "pending" }],
  });
});
