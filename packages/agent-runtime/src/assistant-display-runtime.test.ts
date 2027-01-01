import { afterEach, describe, expect, it } from "vitest";
import type { Agent } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { applyMessageUpdate, orderedAssistantParts, toWireMessageUpdate, type AgentEventEnvelope, type UiMessage } from "@asterdesk/shared";
import { DesktopAgentRuntime } from "./runtime.js";
import { usageToPi } from "./agent-messages.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

describe("ordered display public runtime lifecycle", () => {
  it.each(["stop", "aborted"] as const)("streams intro before search and keeps final boundaries on %s", async (stopReason) => {
    const frames: UiMessage[] = [];
    let live: UiMessage | undefined;
    const runtime = new DesktopAgentRuntime({
      sessionId: "display", mode: "agent", thinkingLevel: "off",
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      provider: { id: "fixture", name: "Fixture", modelId: "fixture", apiKey: "fixture", apiStyle: "openai-chat",
        baseUrl: "https://fixture.invalid/v1", supportsReasoning: false, supportedThinkingLevels: ["off"] },
      host: { call: async <T = unknown>(): Promise<T> => undefined as T },
      onEvent: ({ event }: AgentEventEnvelope) => {
        if (event.type === "message_start" || event.type === "message_end") live = structuredClone(event.message);
        else if (event.type === "message_update") live = applyMessageUpdate(live, JSON.parse(JSON.stringify(toWireMessageUpdate(event))));
        else return;
        frames.push(structuredClone(live));
      },
    });
    cleanups.push(() => runtime.dispose());
    const agent = (runtime as unknown as { agent: Agent }).agent;
    const content = [
      { type: "text", text: "First." },
      { type: "hostedSearch", phase: "web_search_call", blockId: "ws", status: "completed",
        wire: { action: { type: "search", query: "fixture" } } },
      { type: "text", text: "Answer." },
    ] as unknown as AssistantMessage["content"];
    agent.streamFunction = (model) => {
      const message: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
        timestamp: 1, usage: usageToPi(undefined), stopReason, content };
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: "start", partial: { ...message, content: [] } });
        for (const count of [1, 2, 3]) stream.push({ type: "text_delta", contentIndex: count - 1, delta: count === 1 ? "First." : count === 3 ? "Answer." : "",
          partial: { ...message, content: content.slice(0, count) } });
        if (stopReason === "aborted") stream.push({ type: "error", reason: "aborted", error: message });
        else stream.push({ type: "done", reason: "stop", message });
        stream.end();
      });
      return stream;
    };
    await runtime.prompt("Research", undefined, "display-turn");
    await runtime.waitForSettlement();
    const searched = frames.filter((frame) => frame.hostedSearch);
    expect(searched.length).toBeGreaterThan(0);
    for (const frame of searched) {
      const parts = orderedAssistantParts(frame);
      expect(parts?.[0]).toEqual({ type: "text", start: 0, end: 6 });
      expect(parts?.[1]).toEqual({ type: "hostedSearch", roundId: "ws" });
      expect(frame.content).toContain("First.");
    }
    expect(live?.status).toBe(stopReason === "stop" ? "complete" : "aborted");
    expect(live?.assistantParts).toEqual([
      { type: "text", start: 0, end: 6 }, { type: "hostedSearch", roundId: "ws" },
      { type: "text", start: 6, end: 13 },
    ]);
    expect(orderedAssistantParts(JSON.parse(JSON.stringify(live)))).toEqual(live?.assistantParts);
  });
});
